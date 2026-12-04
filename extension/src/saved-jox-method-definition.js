'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { lexSource, signature } = require('./source-lex');
const { loadSelectedJoxClass, rawSavedMethodOffset } = require('./selected-jox-class');
const { canReadDirectCalls, directCalls, plainClass, resolveSavedDirectCall, savedMethodDeclaration } = require('./saved-jox-direct-calls');
const { savedJoxInterfaceDefinition } = require('./saved-jox-interface-definition');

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

function methodPosition(text, member, offset) {
  if (!canReadDirectCalls(member) || offset < member.sourceStart || offset >= member.sourceEnd) return;
  const start = member.sourceStart + (member.sourceStyle === 'cdata' ? '<![CDATA['.length : 0);
  const raw = text.slice(start, member.sourceEnd - (member.sourceStyle === 'cdata' ? ']]>'.length : 0));
  return raw === member.text ? offset - start : decodedOffset(text, member, offset);
}

function isSignatureName(member, position) {
  const { code } = lexSource(member.text);
  const start = code.search(/\S/u);
  return start >= 0 && position >= start && position < start + member.name.length &&
    signature(code)?.name === member.name;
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
  const own = savedMethodDeclaration(snapshot.text, current);
  if (!own) return;
  if (offset >= own.start && offset < own.end) return { ...own, origin: snapshot };
  const position = methodPosition(snapshot.text, current, offset);
  if (position === undefined) return;
  if (isSignatureName(current, position)) return { ...own, origin: snapshot };
  if (!plainClass(snapshot)) return;
  for (const call of directCalls(current, (_name, start, end) => start <= position && position < end)) {
    return resolveSavedDirectCall(snapshot, call.name, isCurrent);
  }
  return savedJoxInterfaceDefinition(snapshot, current, position, isCurrent);
}

module.exports = { savedJoxMethodDefinition };
