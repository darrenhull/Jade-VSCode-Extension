'use strict';

const sax = require('../vendor/sax');
const { identifier, readClass, readSavedFile, readSuperschema, savedSchemaDirectory } = require('./selected-jox-class');
const { scanSavedJoxTypes, savedJoxLocation } = require('./saved-jox-navigation-search');

const MAX_RESULTS = 250;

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

async function findSavedJoxImplementations(project, target, { token, isCurrent = () => true } = {}) {
  const cancelled = () => token?.isCancellationRequested || !isCurrent();
  const cancelledResult = { locations: [], incomplete: true, cancelled: true };
  const empty = reason => ({ locations: [], incomplete: true, reason });
  if (cancelled()) return cancelledResult;
  const { provider } = project;
  if (!identifier(target?.origin?.schema) || !identifier(target?.origin?.name))
    return empty('A saved interface method declaration is required.');
  const directory = await savedSchemaDirectory(provider.root, provider.config);
  const origin = await readClass(directory, target.origin);
  if (cancelled()) return cancelledResult;
  if (!origin || origin.tag !== 'JadeInterface' || origin.file !== target.origin.file ||
      (target.origin.text !== undefined && origin.text !== target.origin.text))
    return empty('Saved direct interface mappings are available for interface method declarations.');
  const wanted = origin.members.find(member => member.tag === 'JadeInterfaceMethod' &&
    declaration(origin, member)?.start === target.start);
  if (!wanted) return empty('The saved interface method declaration could not be verified.');

  const locations = [], parents = new Map(), resolved = new Map(), packages = new Map();
  let incomplete = false;
  async function parent(schema) {
    if (!parents.has(schema)) parents.set(schema, (await readSavedFile(directory, [schema + '.jox'], {},
      source => ({ name: readSuperschema(source, schema) })))?.name);
    return parents.get(schema);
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
      if (matches.length === 1) locations.push(matches[0]);
      if (matches.length > 1) incomplete = true;
    }
  });
  if (cancelled()) return cancelledResult;
  incomplete ||= scan.incomplete;
  locations.sort((a, b) => a.origin.file.localeCompare(b.origin.file) || a.start - b.start);
  return { locations, incomplete, ...(incomplete && { reason: 'Some saved interface mappings could not be verified or exceeded the search limits.' }) };
}

module.exports = { findSavedJoxImplementations };
