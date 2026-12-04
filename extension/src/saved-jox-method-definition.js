'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { lexSource, signature } = require('./source-lex');
const { loadSelectedJoxClass, loadSavedSuperclasses, rawSavedMethodOffset } = require('./selected-jox-class');

function declaration(text, member) {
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

function decodedOffset(text, member, offset) {
  // The XML offset mapper is monotonic, including supplementary characters.
  let first = 0;
  let last = member.text.length;
  while (first < last) {
    const middle = Math.ceil((first + last) / 2);
    const raw = rawSavedMethodOffset(text, member, middle);
    if (raw === undefined) return;
    if (raw <= offset) first = middle;
    else last = middle - 1;
  }
  if (offset >= rawSavedMethodOffset(text, member, first) && offset < rawSavedMethodOffset(text, member, first + 1)) return first;
}

function sameName(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

function directCall(text, member, offset) {
  if (!member.sourceStyle || member.text.length > 262144 || offset < member.sourceStart || offset >= member.sourceEnd) return;
  const start = member.sourceStart + (member.sourceStyle === 'cdata' ? '<![CDATA['.length : 0);
  const raw = text.slice(start, member.sourceEnd - (member.sourceStyle === 'cdata' ? ']]>'.length : 0));
  const position = raw === member.text ? offset - start : decodedOffset(text, member, offset);
  if (position === undefined) return;
  const { code } = lexSource(member.text);
  for (const match of code.matchAll(/(?<![\p{L}\p{N}_$])([A-Za-z_]\w*)\s*\(/dgu)) {
    const [nameStart, nameEnd] = match.indices[1];
    if (position < nameStart || position >= nameEnd) continue;
    if (member.text.slice(nameStart, nameStart + match[0].length) !== match[0]) return;
    const prefix = code.slice(0, nameStart);
    const receiver = /(?<![\p{L}\p{N}_$])self\s*\.\s*$/u.exec(prefix);
    if (receiver) {
      if (/[.:@]\s*$/.test(prefix.slice(0, receiver.index)) || member.text.slice(receiver.index, nameStart) !== receiver[0]) return;
      return match[1];
    }
    if (/[.:@]\s*$/.test(prefix)) return;
    const header = signature(code);
    const signatureEnd = code.indexOf(';');
    const body = /\bbegin\b/i.exec(code.slice(signatureEnd + 1));
    if (header?.name !== member.name || signatureEnd < 0 || !body || nameStart < signatureEnd + 1 + body.index + body[0].length) return;
    // A name anywhere in the signature or declarations can denote a local
    // binding. Leave its resolution to a native semantic provider.
    const declarations = code.slice(code.indexOf(header.name) + header.name.length, signatureEnd + 1 + body.index);
    if ([...declarations.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)].some(token => sameName(token[0], match[1]))) return;
    return match[1];
  }
}

function plainClass(snapshot) {
  return /^<Class(?=\s|>)/.test(snapshot.text.slice(snapshot.start, snapshot.end));
}

async function savedJoxMethodDefinition(project, document, offset, isCurrent) {
  const editorFile = document.uri.fsPath;
  const typeDirectory = path.dirname(editorFile);
  if (path.extname(editorFile).toLowerCase() !== '.jox' || path.basename(typeDirectory) !== 'types') return;
  const target = { schema: path.basename(path.dirname(typeDirectory)), name: path.basename(editorFile, path.extname(editorFile)) };
  const snapshot = await loadSelectedJoxClass(project.provider.root, project.provider.config, target);
  if (!isCurrent()) return;
  if (path.relative(snapshot.file, await fs.realpath(editorFile)) !== '' || snapshot.text !== document.getText())
    throw Error('The open editor does not match the saved JOX declaration.');
  if (!plainClass(snapshot) && snapshot.tag !== 'JadeInterface') return;
  const current = snapshot.members.find(member => member.start <= offset && offset < member.end);
  if (!current || current.kind !== 'method') return;
  const own = declaration(snapshot.text, current);
  if (!own) return;
  if (offset >= own.start && offset < own.end) return { ...own, origin: snapshot };
  if (!plainClass(snapshot)) return;
  const called = directCall(snapshot.text, current, offset);
  if (!called) return;
  const matchesFor = origin => origin.members.filter(member => sameName(member.name, called));
  const local = matchesFor(snapshot);
  const chain = local.length || !snapshot.superclass ? [] :
    (await loadSavedSuperclasses(snapshot, [], undefined, {
      stopAt: origin => !isCurrent() || !plainClass(origin) || matchesFor(origin).length > 0
    })).classes;
  const origin = local.length ? snapshot : chain.at(-1);
  if (!origin || !plainClass(origin)) return;
  const matches = origin === snapshot ? local : matchesFor(origin);
  if (matches.length !== 1 || matches[0].kind !== 'method' || matches[0].name !== called) return;
  const [method] = matches;
  if (origin !== snapshot && (method.access === 'private' || origin.schema !== snapshot.schema &&
      ['subschemaHidden', 'systemOnly', 'unpublished'].includes(method.subAccess))) return;
  const targetRange = declaration(origin.text, method);
  if (targetRange) return { ...targetRange, origin };
}

module.exports = { savedJoxMethodDefinition };
