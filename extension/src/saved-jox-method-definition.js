'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { lexSource } = require('./source-lex');
const { loadSelectedJoxClass, rawSavedMethodOffset } = require('./selected-jox-class');

function declaration(text, member) {
  const openingTag = /<JadeMethod(?=\s|>)(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/y;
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

function directCall(text, member, offset) {
  if (!member.sourceStyle || member.text.length > 262144 || offset < member.sourceStart || offset >= member.sourceEnd) return;
  const start = member.sourceStart + (member.sourceStyle === 'cdata' ? '<![CDATA['.length : 0);
  const raw = text.slice(start, member.sourceEnd - (member.sourceStyle === 'cdata' ? ']]>'.length : 0));
  const position = raw === member.text ? offset - start : decodedOffset(text, member, offset);
  if (position === undefined) return;
  const { code } = lexSource(member.text);
  for (const match of code.matchAll(/(?<![\p{L}\p{N}_])self\s*\.\s*([A-Za-z_]\w*)\s*\(/dgu)) {
    const [nameStart, nameEnd] = match.indices[1];
    if (position < nameStart || position >= nameEnd) continue;
    if (/[.:]\s*$/.test(code.slice(0, match.index)) || member.text.slice(match.index, match.index + match[0].length) !== match[0]) return;
    return match[1];
  }
}

async function savedJoxMethodDefinition(project, document, offset) {
  const editorFile = document.uri.fsPath;
  const typeDirectory = path.dirname(editorFile);
  if (path.extname(editorFile).toLowerCase() !== '.jox' || path.basename(typeDirectory) !== 'types') return;
  const target = { schema: path.basename(path.dirname(typeDirectory)), name: path.basename(editorFile, path.extname(editorFile)) };
  const snapshot = await loadSelectedJoxClass(project.provider.root, project.provider.config, target);
  if (path.relative(snapshot.file, await fs.realpath(editorFile)) !== '' || snapshot.text !== document.getText())
    throw Error('The open editor does not match the saved JOX declaration.');
  if (!/^<Class(?=\s|>)/.test(snapshot.text.slice(snapshot.start, snapshot.end))) return;
  const current = snapshot.members.find(member => member.start <= offset && offset < member.end);
  if (!current || current.kind !== 'method') return;
  const own = declaration(snapshot.text, current);
  if (!own) return;
  if (offset >= own.start && offset < own.end) return own;
  const called = directCall(snapshot.text, current, offset);
  if (!called) return;
  const matches = snapshot.members.filter(member => member.name.toLowerCase() === called.toLowerCase());
  if (matches.length !== 1 || matches[0].kind !== 'method' || matches[0].name !== called) return;
  return declaration(snapshot.text, matches[0]);
}

module.exports = { savedJoxMethodDefinition };
