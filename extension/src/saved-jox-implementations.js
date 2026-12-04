'use strict';

const { createHash } = require('node:crypto');
const sax = require('../vendor/sax');
const { identifier, loadSavedSuperclasses, readClass, readSavedFile, readSuperschema, savedSchemaDirectory } =
  require('./selected-jox-class');
const { scanSavedJoxTypes, savedJoxLocation } = require('./saved-jox-navigation-search');
const { lexSource } = require('./source-lex');

const MAX_RESULTS = 250;
const MAX_METHOD_HEADER = 16 * 1024;
const PRIMITIVE_TYPE = /^(?:Binary|Boolean|Byte|Character|Date|Decimal|Integer|Integer64|Real|String|Time|TimeStamp)$/i;

function reference(value, count) {
  if (typeof value !== 'string') return;
  const parts = value.split('::');
  if (parts.length === count && parts.every(identifier)) return parts;
}

function readPackage({ text }, name) {
  const parser = sax.parser(true);
  let depth = 0, tag, exportedPackage;
  const interfaces = new Set();
  parser.ondoctype = () => { throw Error('DOCTYPE is not supported in saved JOX.'); };
  parser.onerror = error => { throw error; };
  parser.onopentag = ({ name: element, attributes }) => {
    if (depth === 0) {
      if (tag || attributes.name !== name ||
          !['JadeImportedPackage', 'JadeExportedPackage'].includes(element))
        throw Error('Invalid saved Jade package declaration.');
      tag = element;
    } else if (depth === 1 && tag === 'JadeImportedPackage' && element === 'exportedPackage') {
      if (exportedPackage) throw Error('Ambiguous saved Jade package export.');
      exportedPackage = reference(attributes.name, 2);
      if (!exportedPackage) throw Error('Unresolved saved Jade package export.');
    } else if (depth === 1 && tag === 'JadeExportedPackage' && element === 'JadeExportedInterface') {
      if (!identifier(attributes.name)) throw Error('Invalid saved exported interface.');
      interfaces.add(attributes.name);
    }
    ++depth;
  };
  parser.onclosetag = () => { --depth; };
  parser.write(text).close();
  return { tag, exportedPackage, interfaces };
}

function declaration(snapshot, member) {
  // Keep offsets in the original saved XML, including escaped and CRLF source.
  const openingTag = /<[\w:.-]+(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/y;
  openingTag.lastIndex = member.start;
  const header = openingTag.exec(snapshot.text);
  if (!header) return;
  for (const attr of header[0].matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/dg)) {
    if (attr[1] !== 'name' || (attr[2] ?? attr[3]) !== member.name) continue;
    const [first, last] = attr.indices[2] ?? attr.indices[3];
    return { ...savedJoxLocation(snapshot, member.start + first, member.start + last), method: member.name };
  }
}

function confirmedLocation(snapshot, location) {
  return { ...location, sourceHash: createHash('sha256').update(snapshot.text).digest('hex') };
}

function directTags(xml, include = () => true) {
  const parser = sax.parser(true);
  const tags = [];
  let depth = 0;
  parser.ondoctype = () => { throw Error('DOCTYPE is not supported in saved JOX.'); };
  parser.onerror = error => { throw error; };
  parser.onopentag = ({ name }) => { if (depth++ === 1 && include(name)) tags.push(name); };
  parser.onclosetag = () => { --depth; };
  parser.write(xml).close();
  return tags;
}

function instanceMethod(snapshot, member) {
  if (snapshot.tag !== 'Class' || member.tag !== 'JadeMethod' || member.kind !== 'method' ||
      !member.sourceStyle || /^(?:create|delete)$/i.test(member.name) ||
      (member.access && !/^(?:public|protected)$/i.test(member.access)) ||
      (member.subAccess && member.subAccess !== 'subschemaHidden')) return;
  const tags = new Set(directTags(snapshot.text.slice(member.start, member.end)));
  if (['methodInvocation', 'condition', 'controlMethod', 'partitionMethod', 'subschemaCopyFinal']
    .some(tag => tags.has(tag))) return;
  // Resolve only primitive signatures. User type names need a separate schema-qualified binding.
  const { code, excluded } = lexSource(member.text.slice(0, MAX_METHOD_HEADER));
  const header = /^\s*(\w+)\s*\(([^()]*)\)\s*(?::\s*(\w+)(\[\d+\])?\s*)?([\w\s]*);/.exec(code);
  if (!header || header[1] !== member.name || (header[3] && !PRIMITIVE_TYPE.test(header[3]))) return;
  if (excluded.some(range => range.start < header[0].length && range.kind !== 'comment')) return;
  const flags = new Set(header[5].trim().toLowerCase().split(/\s+/).filter(Boolean));
  if ([...flags].some(flag => !['abstract', 'final', 'protected', 'subschemafinal', 'subschemahidden', 'updating'].includes(flag)))
    return;
  const parameters = [];
  for (const group of header[2].trim() ? header[2].split(';') : []) {
    const parameter = /^\s*([a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s*:\s*(\w+)(\[\d+\])?(?:\s+(constant|input|io|output))?\s*$/i.exec(group);
    if (!parameter || !PRIMITIVE_TYPE.test(parameter[2])) return;
    const type = (parameter[2] + (parameter[3] || '')).toLowerCase();
    const usage = parameter[4]?.toLowerCase() || 'constant';
    parameters.push(...parameter[1].split(',').map(() => [type, usage]));
  }
  const access = flags.has('protected') || member.access?.toLowerCase() === 'protected' ? 'protected' : 'public';
  const abstract = flags.has('abstract') || tags.has('abstract');
  if (!abstract && !/^\s*(?:constants|vars|begin)\b/i.test(code.slice(header[0].length))) return;
  return {
    signature: JSON.stringify([parameters, header[3]?.toLowerCase(), header[4], access, flags.has('updating') || tags.has('updating')]),
    abstract,
    final: flags.has('final') || tags.has('final'),
    localOnly: flags.has('subschemafinal') || flags.has('subschemahidden') ||
      tags.has('subschemaFinal') || member.subAccess === 'subschemaHidden'
  };
}

function sameClass(left, right) {
  return left && left.schema === right.schema && left.name === right.name && left.file === right.file;
}

function matchingMethods(type, name) {
  const folded = name.toLowerCase();
  return type.members.filter(member => (member.kind === 'method' || member.kind === 'typeMethod') &&
    member.name.toLowerCase() === folded);
}

async function findSavedJoxImplementations(project, target, { token, isCurrent = () => true } = {}) {
  const cancelled = () => token?.isCancellationRequested || !isCurrent();
  const cancelledResult = { locations: [], incomplete: true, cancelled: true };
  const empty = reason => ({ locations: [], incomplete: true, reason });
  if (cancelled()) return cancelledResult;
  const { provider } = project;
  if (!identifier(target?.origin?.schema) || !identifier(target?.origin?.name))
    return empty('A saved method declaration is required.');
  const directory = await savedSchemaDirectory(provider.root, provider.config);
  const origin = await readClass(directory, target.origin);
  if (cancelled()) return cancelledResult;
  if (!origin || origin.file !== target.origin.file ||
      (target.origin.text !== undefined && origin.text !== target.origin.text))
    return empty('The saved method declaration could not be verified.');
  const interfaceMode = origin.tag === 'JadeInterface';
  const wanted = origin.members.find(member => member.tag === (interfaceMode ? 'JadeInterfaceMethod' : 'JadeMethod') &&
    declaration(origin, member)?.start === target.start);
  if (!wanted) return empty('The saved method declaration could not be verified.');
  const base = interfaceMode ? undefined : instanceMethod(origin, wanted);
  if (!interfaceMode && (!base || matchingMethods(origin, wanted.name).length !== 1))
    return empty('The saved method signature or visibility could not be verified for override discovery.');
  if (base?.final) return { locations: [], incomplete: false };

  const locations = [], parents = new Map(), resolved = new Map(), packages = new Map();
  const classTags = type => directTags(type.text, tag => tag === 'superclass' || tag === 'subAccess');
  const originTags = base && classTags(origin);
  let incomplete = false;
  async function parent(schema) {
    if (!parents.has(schema)) parents.set(schema, (await readSavedFile(directory, [schema + '.jox'], {},
      source => ({ name: readSuperschema(source, schema) })))?.name);
    return parents.get(schema);
  }
  async function isVisibleAncestor(schema, ancestor, stopped) {
    const seen = new Set();
    while (schema && !stopped() && !seen.has(schema) && seen.size < 255) {
      if (schema === ancestor) return true;
      seen.add(schema);
      schema = await parent(schema);
    }
    return false;
  }
  async function classOverride(type, stopped) {
    if (sameClass(type, origin)) return;
    const candidates = matchingMethods(type, wanted.name);
    if (candidates.length === 0) return;
    const path = await loadSavedSuperclasses(type, [], undefined, {
      stopAt: ancestor => stopped() || sameClass(ancestor, origin)
    });
    if (stopped()) return;
    const found = path.classes.at(-1);
    if (!sameClass(found, origin)) {
      if (path.unavailable && !['Object', 'RootSchema::Object'].includes(path.unavailable)) incomplete = true;
      return;
    }
    if (found.text !== origin.text) { incomplete = true; return; }
    let precedingClass = origin, precedingTags = originTags;
    let precedingType = origin, precedingMethod = base;
    for (const descendant of [...path.classes.slice(0, -1).reverse(), type]) {
      if (stopped()) return;
      const tags = classTags(descendant);
      const crossesSchema = descendant.schema !== precedingClass.schema;
      if (descendant.tag !== 'Class' || tags.filter(tag => tag === 'superclass').length !== 1 ||
          (crossesSchema && (precedingTags.includes('subAccess') ||
            !await isVisibleAncestor(descendant.schema, precedingClass.schema, stopped)))) {
        incomplete = true;
        return;
      }
      precedingClass = descendant;
      precedingTags = tags;
      const members = matchingMethods(descendant, wanted.name);
      if (members.length === 0) continue;
      const method = members.length === 1 && instanceMethod(descendant, members[0]);
      if (!method || method.signature !== base.signature || precedingMethod.final ||
          (precedingMethod.localOnly && descendant.schema !== precedingType.schema)) {
        incomplete = true;
        return;
      }
      precedingType = descendant;
      precedingMethod = method;
    }
    if (precedingMethod.abstract) return;
    const location = declaration(type, candidates[0]);
    if (location) locations.push(confirmedLocation(type, location));
    else incomplete = true;
  }
  async function packageAt(schema, name) {
    const key = schema + '::' + name;
    if (!packages.has(key)) packages.set(key, await readSavedFile(directory, [schema, 'packages', name + '.jox'], {},
      source => readPackage(source, name)));
    return packages.get(key);
  }
  async function resolve(schema, mapping, stopped) {
    const local = reference(mapping, 2), imported = reference(mapping, 3);
    if (!local && !imported) return;
    const name = local ? local[0] : imported[1];
    const seen = new Set();
    for (let current = schema; current && !stopped(); current = await parent(current)) {
      if (seen.has(current) || seen.size >= 255) return;
      seen.add(current);
      if (local) {
        const type = await readClass(directory, { schema: current, name });
        if (type) return { schema: type.schema, name: type.name, tag: type.tag };
        continue;
      }
      const importing = await packageAt(current, imported[0]);
      if (!importing) continue;
      if (!importing.exportedPackage) return;
      const [exportingSchema, exportingName] = importing.exportedPackage;
      const exporting = await packageAt(exportingSchema, exportingName);
      if (exporting?.tag !== 'JadeExportedPackage' || !exporting.interfaces.has(name)) return;
      const type = await readClass(directory, { schema: exportingSchema, name });
      if (type) return { schema: type.schema, name: type.name, tag: type.tag };
      return;
    }
  }

  const scan = await scanSavedJoxTypes(directory, {
    stop: () => cancelled() || locations.length >= MAX_RESULTS,
    async visit(type, stopped) {
      if (type.tag === 'JadeInterface' || type.tag === 'PrimType') return;
      if (!interfaceMode) return classOverride(type, stopped);
      const matches = [];
      for (const member of type.members) {
        if (stopped()) return;
        for (const mapping of member.interfaceImplements) {
          if (typeof mapping !== 'string') { incomplete = true; continue; }
          const parts = mapping.split('::');
          if (parts.at(-1) !== wanted.name) continue;
          const key = type.schema + '\0' + mapping;
          if (!resolved.has(key)) resolved.set(key, await resolve(type.schema, mapping, stopped));
          const binding = resolved.get(key);
          if (binding?.tag !== 'JadeInterface') { incomplete = true; continue; }
          if (binding.schema !== origin.schema || binding.name !== origin.name) continue;
          const location = declaration(type, member);
          if (location) matches.push(location);
          else incomplete = true;
          break;
        }
      }
      if (matches.length === 1) locations.push(confirmedLocation(type, matches[0]));
      if (matches.length > 1) incomplete = true;
    }
  });
  if (cancelled()) return cancelledResult;
  incomplete ||= scan.incomplete;
  locations.sort((a, b) => a.origin.file.localeCompare(b.origin.file) || a.start - b.start);
  const feature = interfaceMode ? 'interface mappings' : 'class overrides';
  return { locations, incomplete, ...(incomplete && { reason: `Some saved ${feature} could not be verified or exceeded the search limits.` }) };
}

module.exports = { findSavedJoxImplementations };
