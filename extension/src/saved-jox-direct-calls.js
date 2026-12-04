'use strict';

const { lexSource, signature } = require('./source-lex');
const { loadSavedSuperclasses, rawSavedMethodOffset } = require('./selected-jox-class');

function savedMethodDeclaration(text, member) {
  const openingTag = /<(?:JadeMethod|JadeInterfaceMethod)(?=\s|>)(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/y;
  openingTag.lastIndex = member.start;
  const header = openingTag.exec(text);
  if (!header) return;
  for (const match of header[0].matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/dg)) {
    if (match[1] !== 'name' || (match[2] ?? match[3]) !== member.name) continue;
    const [start, end] = match.indices[2] || match.indices[3];
    return { start: member.start + start, end: member.start + end };
  }
}

function sameName(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

function isDirectCall(code, member, match) {
  const [nameStart] = match.indices[1];
  if (member.text.slice(nameStart, nameStart + match[0].length) !== match[0]) return false;
  const prefix = code.slice(0, nameStart);
  const receiver = /(?<![\p{L}\p{N}_$])self\s*\.\s*$/u.exec(prefix);
  if (receiver) return !/[.:@]\s*$/.test(prefix.slice(0, receiver.index)) && member.text.slice(receiver.index, nameStart) === receiver[0];
  if (/[.:@]\s*$/.test(prefix)) return false;
  const header = signature(code);
  const signatureEnd = code.indexOf(';');
  const body = /\bbegin\b/i.exec(code.slice(signatureEnd + 1));
  if (header?.name !== member.name || signatureEnd < 0 || !body || nameStart < signatureEnd + 1 + body.index + body[0].length) return false;
  // A name in the signature or declarations can denote a local binding.
  const declarations = code.slice(code.indexOf(header.name) + header.name.length, signatureEnd + 1 + body.index);
  return ![...declarations.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)].some(token => sameName(token[0], match[1]));
}

function canReadDirectCalls(member) {
  return Boolean(member.sourceStyle) && member.text.length <= 262144;
}

function* directCalls(member, include) {
  if (!canReadDirectCalls(member)) return;
  const { code } = lexSource(member.text);
  for (const match of code.matchAll(/(?<![\p{L}\p{N}_$])([A-Za-z_]\w*)\s*\(/dgu)) {
    const [start, end] = match.indices[1];
    if (include(match[1], start, end) && isDirectCall(code, member, match)) yield { name: match[1], start, end };
  }
}

function* findDirectSavedCalls(text, member, name) {
  if (!member.text.includes(name)) return;
  for (const call of directCalls(member, candidate => candidate === name)) {
    const range = rawSavedCallRange(text, member, call);
    if (range) yield range;
  }
}

function rawSavedCallRange(text, member, call) {
  const start = rawSavedMethodOffset(text, member, call.start);
  const end = rawSavedMethodOffset(text, member, call.end);
  if (start !== undefined && end !== undefined && text.slice(start, end) === call.name) return { start, end };
}

function plainClass(snapshot) {
  return /^<Class(?=\s|>)/.test(snapshot.text.slice(snapshot.start, snapshot.end));
}

async function resolveSavedDirectCall(snapshot, called, isCurrent, cache) {
  if (!plainClass(snapshot) || !isCurrent()) return;
  const matchesFor = origin => origin.members.filter(member => sameName(member.name, called));
  const local = matchesFor(snapshot);
  const chain = local.length || !snapshot.superclass ? [] :
    (await loadSavedSuperclasses(snapshot, [], cache, {
      stopAt: origin => !isCurrent() || !plainClass(origin) || matchesFor(origin).length > 0
    })).classes;
  const origin = local.length ? snapshot : chain.at(-1);
  if (!origin || !plainClass(origin) || !isCurrent()) return;
  const matches = origin === snapshot ? local : matchesFor(origin);
  if (matches.length !== 1 || matches[0].tag !== 'JadeMethod' || matches[0].kind !== 'method' || matches[0].name !== called) return;
  const [method] = matches;
  if (origin !== snapshot && (method.access === 'private' || origin.schema !== snapshot.schema &&
      ['subschemaHidden', 'systemOnly', 'unpublished'].includes(method.subAccess))) return;
  const targetRange = savedMethodDeclaration(origin.text, method);
  if (targetRange) return { ...targetRange, origin };
}

module.exports = { canReadDirectCalls, directCalls, findDirectSavedCalls, plainClass, rawSavedCallRange, resolveSavedDirectCall, savedMethodDeclaration };
