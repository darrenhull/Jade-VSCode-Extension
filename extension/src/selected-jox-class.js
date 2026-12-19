'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sax = require('../vendor/sax');
const { decodeSourceBytes } = require('./source-file-text');
const { resolveSchemaFolder } = require('./schema-folder');

const memberKinds = new Map([
  ['Attribute', 'property'], ['PrimAttribute', 'property'], ['CompAttribute', 'property'],
  ['ExternalPrimAttribute', 'property'], ['JadeDynamicPrimAttribute', 'property'],
  ['JadeDynamicCompAttribute', 'property'], ['RelationalAttribute', 'property'], ['ActiveXAttribute', 'property'],
  ['Reference', 'reference'], ['ImplicitInverseRef', 'reference'], ['ExplicitInverseRef', 'reference'],
  ['ExternalReference', 'reference'], ['JadeDynamicImplicitInverseRef', 'reference'],
  ['Method', 'method'], ['JadeMethod', 'method'], ['JadeInterfaceMethod', 'method'],
  ['ExternalMethod', 'method'], ['JadeImportedMethod', 'method'], ['JadeWebServicesMethod', 'method'],
  ['Constant', 'constant'],
]);
const typeTags = new Set(['Class', 'GUIClass', 'CollClass', 'JadeImportedClass',
  'ExternalClass', 'ExternalCollClass', 'ExceptionClass', 'JadeInterface', 'PrimType',
  'JadeWebServicesClass', 'JadeWebServiceConsumerClass', 'JadeWebServiceProviderClass',
  'JadeWebServiceSoapHeaderClass']);
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ANCESTORS = 255;
const MAX_LOOKUPS = 768, MAX_CACHE_ENTRIES = 256;

function contained(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function identifier(value) {
  return typeof value === 'string' && value.length <= 255 &&
    /^[\p{L}_][\p{L}\p{N}_]*$/u.test(value) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(value);
}

async function repositoryRoot(start) {
  for (let current = start;; current = path.dirname(current)) {
    try {
      const metadata = await fs.lstat(path.join(current, '.git'));
      if (metadata.isFile() || metadata.isDirectory()) return current;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current === path.dirname(current)) throw Error('The configured schemaPath needs a saved Git checkout.');
  }
}

async function sourceRoot(projectRoot, config) {
  const configured = config.workspaceRoots ?? [projectRoot];
  if (!Array.isArray(configured) || configured.length !== 1 || typeof configured[0] !== 'string')
    throw Error('Choose exactly one saved JOX source root for the selected class.');
  const root = path.resolve(projectRoot, configured[0]);
  const base = config.schemaPath === undefined ? root : await repositoryRoot(root);
  const location = resolveSchemaFolder(base, config.schemaPath);
  if (!contained(root, location))
    throw Error('The configured schemaPath escapes the selected JOX source root.');
  const physicalRoot = await fs.realpath(root);
  const directory = await fs.realpath(location);
  if (!contained(physicalRoot, directory))
    throw Error('The configured schemaPath redirects outside the selected JOX source root.');
  return directory;
}

function createSavedClassCache() {
  return { entries: new Map(), bytes: 0 };
}

function clearCacheEntry(cache, key) {
  if (cache?.entries.has(key)) {
    cache.bytes -= cache.entries.get(key).size;
    cache.entries.delete(key);
  }
}

function signature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function readSavedFile(directory, relativeParts, { cache, observed } = {}, decode) {
  const key = path.join(directory, ...relativeParts);
  observed?.add(key);
  let stat;
  let selected = directory;
  try {
    for (const [index, component] of relativeParts.entries()) {
      selected = path.join(selected, component);
      const entry = await fs.lstat(selected, { bigint: true });
      stat = entry;
      if (entry.isSymbolicLink() || !(index === relativeParts.length - 1 ? entry.isFile() : entry.isDirectory()))
        throw Error('The saved JOX path is redirected or invalid: ' + selected);
    }
    const file = await fs.realpath(selected);
    if (!contained(directory, file)) throw Error('The saved JOX path redirects outside the selected source root.');
    if (!decode) return { file };
    const stamp = signature(stat);
    const cached = cache?.entries.get(key);
    if (cached?.file === file && cached.stamp === stamp) return cached.value;
    clearCacheEntry(cache, key);
    const handle = await fs.open(file, 'r');
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size > MAX_BYTES)
        throw Error('The selected saved JOX file is unavailable or exceeds the file size limit.');
      const size = Number(before.size);
      if (signature(before) !== stamp) throw Error('The selected saved JOX file changed during reading. Retry the class view.');
      const content = Buffer.alloc(size + 1);
      let used = 0;
      while (used < content.length) {
        const { bytesRead } = await handle.read(content, used, content.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (used !== size || signature(after) !== stamp)
        throw Error('The selected saved JOX file changed during reading. Retry the class view.');
      const text = decodeSourceBytes(content.subarray(0, used));
      const value = decode({ file, text });
      clearCacheEntry(cache, key);
      if (cache && cache.entries.size < MAX_CACHE_ENTRIES && cache.bytes + size <= MAX_BYTES * 2) {
        cache.entries.set(key, { file, stamp, size, value });
        cache.bytes += size;
      }
      return value;
    } finally { await handle.close(); }
  } catch (error) {
    clearCacheEntry(cache, key);
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
}

function parseClass(text, file, { schema, name }, directory, { declarations = false } = {}) {
  const parser = sax.parser(true, { trim: false, normalize: false });
  const stack = [], members = [], ids = new Set(), implementedInterfaces = [];
  let root, superclass, superclassRange;
  parser.ondoctype = () => { throw Error('DOCTYPE is not supported in saved JOX.'); };
  parser.onerror = error => { throw error; };
  parser.onopentag = node => {
    const depth = stack.length, { name: tag, attributes } = node;
    // SAX offsets are one-based through the current character.
    const entry = { tag, name: attributes.name, start: parser.startTagPosition - 1, bodyStart: parser.position, text: '' };
    if (depth === 0) {
      if (root || !typeTags.has(tag) || attributes.name !== name)
        throw Error('The saved JOX file does not declare ' + schema + '::' + name + '.');
      root = entry;
    } else if (depth === 1) {
      if (tag === 'superclass') {
        if (declarations && (superclassRange || !attributes.name)) throw Error('Invalid JOX superclass declaration.');
        superclass = attributes.name;
        superclassRange = { start: entry.start, end: entry.bodyStart };
      }
      entry.kind = memberKinds.get(tag);
    } else if (depth === 2 && stack[1].kind) {
      const member = stack[1];
      if (tag === 'type') {
        if (declarations && ['property', 'reference'].includes(member.kind) &&
            (member.type !== undefined || !attributes.name)) throw Error('Invalid JOX member type.');
        member.type = attributes.name;
      }
      if (tag === 'typeMethod') member.typeMethod = true;
    }
    if (depth === 2 && stack[1].tag === 'implementedInterfaces' &&
        (tag === 'JadeInterface' || tag === 'JadeImportedInterface')) {
      implementedInterfaces.push({ tag, name: attributes.name });
    }
    if (depth === 3 && stack[1].kind === 'method' && stack[2].tag === 'interfaceImplements' &&
        tag === 'JadeInterfaceMethod') {
      (stack[1].interfaceImplements ??= []).push(attributes.name);
    }
    if (depth > 2 && stack[2]?.tag === 'source') stack[2].complex = true;
    stack.push(entry);
  };
  parser.ontext = parser.oncdata = value => {
    if (stack.length === 3 && stack[1].kind && ['source', 'access', 'subAccess', 'unitTestFlags'].includes(stack[2].tag))
      stack[2].text += value;
  };
  parser.onclosetag = () => {
    const entry = stack.pop();
    if (stack.length === 2 && stack[1].kind) {
      const member = stack[1];
      if (entry.tag === 'source') {
        member.text = entry.text;
        member.sourceStart = entry.bodyStart;
        member.sourceEnd = Math.max(entry.bodyStart, text.lastIndexOf('</', parser.position - 1));
        const raw = text.slice(member.sourceStart, member.sourceEnd);
        member.sourceStyle = entry.complex || text[entry.bodyStart - 2] === '/' ? undefined :
          !raw.includes('<') ? 'escaped' : /^<!\[CDATA\[[\s\S]*?\]\]>$/.test(raw) ? 'cdata' : undefined;
      } else if (entry.tag === 'access' || entry.tag === 'subAccess' || entry.tag === 'unitTestFlags') member[entry.tag] = entry.text.trim();
    }
    if (stack.length !== 1 || !entry.kind) return;
    if (!entry.name) throw Error('A saved JOX member has no name in ' + schema + '::' + name + '.');
    const kind = entry.kind === 'method' && entry.typeMethod ? 'typeMethod' : entry.kind;
    const id = JSON.stringify([schema, name, kind, entry.name]);
    if (ids.has(id)) throw Error('Duplicate saved JOX member ' + entry.name + ' in ' + schema + '::' + name + '.');
    ids.add(id);
    const end = parser.position;
    members.push({ id, name: entry.name, kind, owner: name, schema, tag: entry.tag,
      interfaceImplements: entry.interfaceImplements ?? [],
      unitTestFlags: entry.unitTestFlags, access: entry.access, subAccess: entry.subAccess === 'hidden' ? 'subschemaHidden' : entry.subAccess, detail: [entry.type, entry.access].filter(Boolean).join(' · '),
      ...(declarations ? { declaredType: entry.type, openingEnd: entry.bodyStart } : {}),
      start: entry.start, end, sourceStart: entry.sourceStart, sourceEnd: entry.sourceEnd, sourceStyle: entry.sourceStyle,
      text: entry.sourceStyle ? entry.text : entry.text || text.slice(entry.start, end) });
  };
  try {
    parser.write(text).close();
    if (!root) throw Error('The saved JOX file does not declare ' + schema + '::' + name + '.');
  } catch (cause) {
    throw Error('Cannot read saved JOX ' + file + '. ' + cause.message, { cause });
  }
  return { file, directory, schema, name, superclass, tag: root.tag, implementedInterfaces, members,
    start: root.start, end: root.bodyStart, ...(declarations ? { superclassRange } : {}), text };
}

function rawSavedMethodOffset(rawDocument, member, offset) {
  const { sourceStyle, sourceStart, sourceEnd, text } = member;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || !Number.isSafeInteger(sourceStart) ||
      !Number.isSafeInteger(sourceEnd) || sourceEnd < sourceStart || sourceEnd > rawDocument.length) return;
  const raw = rawDocument.slice(sourceStart, sourceEnd);
  if (sourceStyle === 'cdata') return raw.slice(9, -3) === text ? sourceStart + 9 + offset : undefined;
  if (sourceStyle !== 'escaped') return;
  let shift = 0;
  for (const entity of raw.matchAll(/&([^;]+);/gu)) {
    const rawStart = entity.index, decodedStart = rawStart - shift;
    if (offset <= decodedStart) break;
    const name = entity[1].toLowerCase();
    const length = name.startsWith('#x') ? (Number.parseInt(name.slice(2), 16) > 0xffff ? 2 : 1) :
      name.startsWith('#') ? (Number.parseInt(name.slice(1), 10) > 0xffff ? 2 : 1) :
      (sax.ENTITIES[entity[1]] || sax.ENTITIES[name])?.length;
    if (!length) return;
    if (offset < decodedStart + length) return sourceStart + rawStart;
    shift += entity[0].length - length;
  }
  const position = sourceStart + offset + shift;
  return position <= sourceEnd ? position : undefined;
}

async function readClass(directory, target, reads) {
  return readSavedFile(directory, [target.schema, 'types', target.name + '.jox'], reads,
    source => parseClass(source.text, source.file, target, directory));
}

function requireClassIdentity(target) {
  if (!identifier(target?.schema) || !identifier(target?.name))
    throw Error('Invalid schema-qualified saved JOX class.');
}

// The schema picker only needs the saved declarations' names. The native
// provider validates the selected schema against the execution snapshot.
async function savedSchemaDirectory(projectRoot, config) {
  let directory;
  try {
    directory = await sourceRoot(projectRoot, config);
  } catch (error) {
    if (config.schemaPath !== undefined || config.workspaceRoots?.length > 1 ||
        !['ENOENT', 'ENOTDIR'].includes(error.cause?.code)) throw error;
    const [root = projectRoot] = config.workspaceRoots || [];
    const nested = path.resolve(projectRoot, root, 'sources');
    directory = await sourceRoot(projectRoot, { ...config, workspaceRoots: [nested] });
  }
  return directory;
}

async function savedSchemaNames(directory) {
  const names = [];
  const files = await fs.opendir(directory);
  for await (const entry of files) {
    if (!entry.isFile() || !/\.jox$/i.test(entry.name)) continue;
    const name = entry.name.slice(0, -4);
    if (identifier(name)) names.push(name);
    if (names.length >= 4096) break;
  }
  return names.sort((left, right) => left.localeCompare(right));
}

async function listSavedJoxSchemas(projectRoot, config) {
  return savedSchemaNames(await savedSchemaDirectory(projectRoot, config));
}

async function listSavedJoxTests(projectRoot, config, { schemas = [], cache, token, onWarning = () => {} } = {}) {
  const directory = await savedSchemaDirectory(projectRoot, config);
  const names = await savedSchemaNames(directory);
  const conventional = names.filter(name => /Test(?:ing|s)?(?:Schema)?$/i.test(name));
  const selected = schemas.length ? schemas : conventional.length ? conventional : names;
  const results = [];
  for (const schema of new Set(selected)) {
    if (token?.isCancellationRequested) break;
    if (!identifier(schema) || !names.includes(schema)) {
      onWarning('No saved JOX schema named ' + schema);
      continue;
    }
    const types = path.join(directory, schema, 'types');
    try {
      const physical = await fs.realpath(types);
      if (path.relative(directory, physical) !== path.join(schema, 'types')) continue;
      for await (const entry of await fs.opendir(physical)) {
        if (token?.isCancellationRequested) break;
        if (!entry.isFile() || !entry.name.endsWith('.jox')) continue;
        const name = entry.name.slice(0, -4);
        if (!identifier(name)) continue;
        try {
          const file = await readSavedFile(directory, [schema, 'types', entry.name], { cache }, input => {
            if (!input.text.includes('<unitTestFlags')) return { tests: [] };
            const type = parseClass(input.text, input.file, { schema, name }, directory);
            return { tests: type.members.filter(member => ['method', 'typeMethod'].includes(member.kind) &&
              /(?:^|[|,\s])Test(?:$|[|,\s])/u.test(member.unitTestFlags || '')).map(member => ({
                id: member.id, name: member.name, file: input.file, savedTest: true,
                qualifiedName: { schema, type: name, member: member.name },
                testIdentity: { schema, class: name, method: member.name }
              })) };
          });
          if (file) results.push(...file.tests);
        } catch (error) { onWarning(error.message); }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') onWarning(error.message);
    }
  }
  return results.sort((left, right) => left.id.localeCompare(right.id));
}

async function locateSelectedJoxClass(projectRoot, config, target) {
  requireClassIdentity(target);
  try {
    const directory = await sourceRoot(projectRoot, config);
    const saved = await readSavedFile(directory, [target.schema, 'types', target.name + '.jox']);
    return saved?.file;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
}

async function loadSelectedJoxClass(projectRoot, config, target, cache) {
  requireClassIdentity(target);
  const directory = await sourceRoot(projectRoot, config);
  const snapshot = await readClass(directory, target, { cache });
  if (!snapshot)
    throw Object.assign(Error('No saved JOX file is available for ' + target.schema + '::' + target.name + ' in the selected checkout.'),
      { code: 'JADE_SELECTED_SAVED_CLASS_MISSING' });
  return snapshot;
}

function readSuperschema({ file, text }, schema) {
  const parser = sax.parser(true);
  let depth = 0, parent, seenRoot = false;
  parser.ondoctype = () => { throw Error('DOCTYPE is not supported in saved JOX.'); };
  parser.onerror = error => { throw error; };
  parser.onopentag = ({ name, attributes }) => {
    if (!depth) {
      if (seenRoot || name !== 'Schema' || attributes.name !== schema)
        throw Error('The saved JOX file does not declare schema ' + schema + '.');
      seenRoot = true;
    } else if (depth === 1 && name === 'superschema') {
      if (parent || !identifier(attributes.name)) throw Error('Invalid saved superschema in ' + schema + '.');
      parent = attributes.name;
    }
    ++depth;
  };
  parser.onclosetag = () => { --depth; };
  try {
    parser.write(text).close();
    if (!seenRoot) throw Error('The saved JOX file does not declare schema ' + schema + '.');
  } catch (cause) {
    throw Error('Cannot read saved JOX ' + file + '. ' + cause.message, { cause });
  }
  return parent;
}

async function loadSavedSuperclasses(snapshot, workingClasses = [], cache, { stopAt } = {}) {
  const keyOf = ({ schema, name }) => schema + '::' + name;
  const workingIndex = new Map(workingClasses.map((type, index) => [keyOf(type), index]));
  for (const [index, type] of workingClasses.entries()) {
    if (type.declared && !workingIndex.has(keyOf(type.declared))) workingIndex.set(keyOf(type.declared), index);
  }
  const { directory } = snapshot, classes = [], headers = new Map(), visitedClasses = new Set();
  const observed = new Set(), reads = { cache, observed };
  let lookups = 0, characters = 0;
  function checkLimit(text) {
    characters += text?.length || 0;
    if (lookups > MAX_LOOKUPS || characters > MAX_BYTES * 2)
      throw Error('The saved JOX inheritance lookup exceeded its limits.');
  }
  async function findParent(schema, reference) {
    const parts = reference.split('::');
    if (parts.length > 2 || !parts.every(identifier))
      return;
    if (parts.length === 2) {
      ++lookups;
      checkLimit();
      return readClass(directory, { schema: parts[0], name: parts[1] }, reads);
    }
    const visitedSchemas = new Set();
    while (schema) {
      if (visitedSchemas.has(schema)) throw Error('Saved JOX schema inheritance cycle at ' + schema + '.');
      visitedSchemas.add(schema);
      ++lookups; checkLimit();
      const parent = await readClass(directory, { schema, name: reference }, reads);
      if (parent) return parent;
      if (!headers.has(schema)) {
        ++lookups; checkLimit();
        const header = await readSavedFile(directory, [schema + '.jox'], reads,
          source => ({ parent: readSuperschema(source, schema), length: source.text.length }));
        if (header) characters += header.length;
        checkLimit();
        headers.set(schema, header?.parent);
      }
      schema = headers.get(schema);
    }
  }
  let current = snapshot;
  while (true) {
    const key = keyOf(current);
    if (visitedClasses.has(key)) throw Error('Saved JOX class inheritance cycle at ' + key + '.');
    visitedClasses.add(key);
    const index = workingIndex.get(key);
    const deployedParent = index === undefined ? undefined : workingClasses[index + 1];
    const reference = current.superclass;
    if (!reference && !deployedParent) return { classes, observed };
    let parent = reference ? await findParent(current.schema, reference) : undefined;
    const declaringParent = deployedParent?.declared ?? deployedParent;
    if (!parent && deployedParent && (!reference || reference === deployedParent.name || reference === keyOf(deployedParent) ||
        reference === declaringParent.name || reference === keyOf(declaringParent))) {
      if (identifier(declaringParent.schema) && identifier(declaringParent.name)) {
        ++lookups;
        checkLimit();
        parent = await readClass(directory, declaringParent, reads);
      }
      parent ??= { ...declaringParent, workingOnly: true };
    }
    if (!parent) return { classes, observed, unavailable: reference };
    if (classes.length >= MAX_ANCESTORS) throw Error('The saved JOX class inheritance depth exceeded its limit.');
    checkLimit(parent.text);
    classes.push(parent);
    if (stopAt?.(parent)) return { classes, observed };
    current = parent;
  }
}

module.exports = { parseClass, rawSavedMethodOffset, listSavedJoxSchemas, listSavedJoxTests, createSavedClassCache,
  locateSelectedJoxClass, loadSelectedJoxClass, loadSavedSuperclasses, savedSchemaDirectory, readSavedFile, readClass,
  readSuperschema, identifier };
