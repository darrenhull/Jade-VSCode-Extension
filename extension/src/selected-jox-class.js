'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sax = require('../vendor/sax');
const { decodeSourceBytes } = require('./source-file-text');
const { resolveSchemaFolder } = require('./schema-folder');

const memberKinds = new Map([
  ['PrimAttribute', 'property'], ['CompAttribute', 'property'],
  ['ImplicitInverseRef', 'reference'], ['ExplicitInverseRef', 'reference'],
  ['JadeMethod', 'method'], ['JadeInterfaceMethod', 'method'],
  ['ExternalMethod', 'method'], ['JadeImportedMethod', 'method'],
  ['Constant', 'constant'],
]);
const typeTags = new Set(['Class', 'GUIClass', 'CollClass', 'JadeImportedClass',
  'ExternalClass', 'JadeInterface', 'PrimType']);
const MAX_BYTES = 32 * 1024 * 1024;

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

async function readClassFile(projectRoot, config, { schema, name }) {
  const configured = config.workspaceRoots ?? [projectRoot];
  if (!Array.isArray(configured) || configured.length !== 1 || typeof configured[0] !== 'string')
    throw Error('Choose exactly one saved JOX source root for the selected class.');
  const root = path.resolve(projectRoot, configured[0]);
  const base = config.schemaPath === undefined ? root : await repositoryRoot(root);
  const location = resolveSchemaFolder(base, config.schemaPath);
  if (!contained(root, location))
    throw Error('The configured schemaPath escapes the selected JOX source root.');
  const relativeParts = [schema, 'types', name + '.jox'];
  let selected = location;
  try {
    for (const [index, component] of relativeParts.entries()) {
      selected = path.join(selected, component);
      const entry = await fs.lstat(selected);
      if (entry.isSymbolicLink() || !(index === 2 ? entry.isFile() : entry.isDirectory()))
        throw Error('The saved JOX path is redirected or invalid: ' + selected);
    }
    const physicalRoot = await fs.realpath(root);
    const file = await fs.realpath(selected);
    if (!contained(physicalRoot, file)) throw Error('The saved JOX path redirects outside the selected source root.');
    const handle = await fs.open(file, 'r');
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > MAX_BYTES)
        throw Error('The selected saved JOX file is unavailable or exceeds the file size limit.');
      const content = Buffer.alloc(before.size + 1);
      let used = 0;
      while (used < content.length) {
        const { bytesRead } = await handle.read(content, used, content.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await handle.stat();
      if (used !== before.size || before.mtimeMs !== after.mtimeMs || before.size !== after.size)
        throw Error('The selected saved JOX file changed during reading. Retry the class view.');
      return { file, text: decodeSourceBytes(content.subarray(0, used)) };
    } finally { await handle.close(); }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      throw Error('No saved JOX file is available for ' + schema + '::' + name + ' in the selected checkout.');
    throw error;
  }
}

function parseClass(text, file, { schema, name }) {
  const parser = sax.parser(true, { trim: false, normalize: false });
  const stack = [], members = [], ids = new Set();
  let root, superclass;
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
      if (tag === 'superclass') superclass = attributes.name;
      entry.kind = memberKinds.get(tag);
    } else if (depth === 2 && stack[1].kind) {
      const member = stack[1];
      if (tag === 'type') member.type = attributes.name;
      if (tag === 'typeMethod') member.typeMethod = true;
    }
    stack.push(entry);
  };
  parser.ontext = parser.oncdata = value => {
    if (stack.length === 3 && stack[1].kind && ['source', 'access'].includes(stack[2].tag))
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
      } else if (entry.tag === 'access') member.access = entry.text.trim();
    }
    if (stack.length !== 1 || !entry.kind) return;
    if (!entry.name) throw Error('A saved JOX member has no name in ' + schema + '::' + name + '.');
    const kind = entry.kind === 'method' && entry.typeMethod ? 'typeMethod' : entry.kind;
    const id = JSON.stringify([schema, name, kind, entry.name]);
    if (ids.has(id)) throw Error('Duplicate saved JOX member ' + entry.name + ' in ' + schema + '::' + name + '.');
    ids.add(id);
    const end = parser.position;
    members.push({ id, name: entry.name, kind, owner: name, schema,
      detail: [entry.type, entry.access].filter(Boolean).join(' · '),
      start: entry.start, end, sourceStart: entry.sourceStart, sourceEnd: entry.sourceEnd,
      text: entry.text || text.slice(entry.start, end) });
  };
  try {
    parser.write(text).close();
    if (!root) throw Error('The saved JOX file does not declare ' + schema + '::' + name + '.');
  } catch (cause) {
    throw Error('Cannot read saved JOX ' + file + '. ' + cause.message, { cause });
  }
  return { file, schema, name, superclass, members, start: root.start, end: root.bodyStart, text };
}

async function loadSelectedJoxClass(projectRoot, config, target) {
  if (!identifier(target?.schema) || !identifier(target?.name))
    throw Error('Invalid schema-qualified saved JOX class.');
  const { file, text } = await readClassFile(projectRoot, config, target);
  return parseClass(text, file, target);
}

module.exports = { loadSelectedJoxClass };
