'use strict';

const { lexSource, parseParameters } = require('./source-lex');
const { identifier, readClass, readSavedFile, readSuperschema } = require('./selected-jox-class');
const { canReadDirectCalls, rawSavedCallRange, savedMethodDeclaration } = require('./saved-jox-direct-calls');

function receiverType(code, member, receiver, offset) {
  const header = /^\s*([A-Za-z_]\w*)\s*\(([^)]*)\)[^;]*;/.exec(code);
  if (header?.[1] !== member.name) return;
  const afterHeader = code.slice(header[0].length);
  const begin = /\bbegin\b/i.exec(afterHeader);
  if (!begin || offset < header[0].length + begin.index + begin[0].length) return;
  const localSection = afterHeader.slice(0, begin.index).trim();
  if (localSection && !/^vars\b/i.test(localSection)) return;

  // Reject partial lexical matches, including qualifiers, arrays and duplicate
  // parameter/local declarations. The existing lexer owns parameter metadata.
  const declarations = [header[2], localSection.replace(/^vars\b/i, '')].flatMap(block => block.split(';'));
  const matches = declarations.filter(declaration => {
    const names = declaration.split(':', 1)[0].match(/[\p{L}_][\p{L}\p{N}_]*/gu) || [];
    return names.some(name => name.toLowerCase() === receiver.toLowerCase());
  });
  if (matches.length !== 1) return;
  const [declaration] = matches;
  if (!/^\s*[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*:\s*[A-Za-z_]\w*(?:\s+(?:input|output|io|constant))?\s*$/.test(declaration)) return;
  const bindings = parseParameters(declaration).filter(binding => binding.name.toLowerCase() === receiver.toLowerCase());
  if (bindings.length === 1 && bindings[0].name === receiver && identifier(bindings[0].type)) return bindings[0].type;
}

async function visibleType(snapshot, name, isCurrent, cache) {
  const visited = new Set();
  let schema = snapshot.schema;
  while (schema && isCurrent()) {
    if (visited.has(schema) || visited.size >= 255) return;
    visited.add(schema);
    const type = await readClass(snapshot.directory, { schema, name }, { cache });
    if (type || !isCurrent()) return type;
    schema = (await readSavedFile(snapshot.directory, [schema + '.jox'], { cache },
      source => ({ parent: readSuperschema(source, schema) })))?.parent;
  }
}

function* interfaceCalls(member, include) {
  if (!canReadDirectCalls(member)) return;
  const { code } = lexSource(member.text);
  for (const match of code.matchAll(/(?<![\p{L}\p{N}_$])([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*\(/dgu)) {
    const [start, end] = match.indices[2];
    if (!include(match[2], start, end)) continue;
    if (/[.:@]\s*$/.test(code.slice(0, match.index)) ||
        member.text.slice(match.index, match.index + match[0].length) !== match[0]) continue;
    const type = receiverType(code, member, match[1], match.index);
    if (type) yield { type, name: match[2], start, end };
  }
}

async function resolveSavedInterfaceCall(snapshot, call, isCurrent, cache) {
  const origin = await visibleType(snapshot, call.type, isCurrent, cache);
  if (!isCurrent() || origin?.tag !== 'JadeInterface') return;
  const methods = origin.members.filter(method => method.name.toLowerCase() === call.name.toLowerCase());
  if (methods.length !== 1 || methods[0].tag !== 'JadeInterfaceMethod' ||
      methods[0].kind !== 'method' || methods[0].name !== call.name) return;
  const [method] = methods;
  if (method.access === 'private' || origin.schema !== snapshot.schema &&
      ['subschemaHidden', 'systemOnly', 'unpublished'].includes(method.subAccess)) return;
  const declaration = savedMethodDeclaration(origin.text, method);
  if (declaration) return { ...declaration, origin };
}

async function savedJoxInterfaceDefinition(snapshot, member, position, isCurrent) {
  for (const call of interfaceCalls(member, (_name, start, end) => start <= position && position < end))
    return resolveSavedInterfaceCall(snapshot, call, isCurrent);
}

function* findSavedInterfaceCalls(text, member, name) {
  if (!member.text.includes(name)) return;
  for (const call of interfaceCalls(member, candidate => candidate === name)) {
    const range = rawSavedCallRange(text, member, call);
    if (range) yield { ...range, type: call.type, name: call.name };
  }
}

module.exports = { findSavedInterfaceCalls, resolveSavedInterfaceCall, savedJoxInterfaceDefinition };
