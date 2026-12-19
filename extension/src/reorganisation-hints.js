'use strict';

const { parseClass } = require('./selected-jox-class');
const maxSourceLength = 1024 * 1024;
const maxHints = 50;
const supportedClass = new Set(['Class', 'GUIClass', 'CollClass', 'ExceptionClass']);
const stored = new Set(['PrimAttribute', 'CompAttribute', 'Attribute', 'Reference',
  'ImplicitInverseRef', 'ExplicitInverseRef']);
const label = value => String(value ?? '(none)').replace(/[^\p{L}\p{N}_:. -]/gu, '?').slice(0, 120);

function compareDeclarations(identity, before, after) {
  const unknown = {state: 'unknown', hints: []};
  if (!before || !after || before.length > maxSourceLength || after.length > maxSourceLength) return unknown;
  let oldClass, newClass;
  try {
    const parse = text => parseClass(text, identity.name, identity, undefined, {declarations: true});
    oldClass = parse(before);
    newClass = parse(after);
  } catch {
    return unknown;
  }
  if (!supportedClass.has(oldClass.tag) || oldClass.tag !== newClass.tag) return unknown;

  const name = label(identity.schema) + '::' + label(identity.name);
  const root = {start: newClass.start, end: newClass.end};
  const hints = [];
  const add = (range, message) => {
    if (hints.length < maxHints) hints.push({...range, message});
  };
  if (oldClass.superclass !== newClass.superclass)
    add(newClass.superclassRange ?? root,
      `${name}: superclass changed from ${label(oldClass.superclass)} to ${label(newClass.superclass)}.`);

  const members = model => {
    const result = new Map();
    for (const member of model.members) {
      if (!stored.has(member.tag)) continue;
      if (result.has(member.name)) return;
      result.set(member.name, member);
    }
    return result;
  };
  const previous = members(oldClass), current = members(newClass);
  if (!previous || !current) return unknown;
  for (const [key, member] of previous) {
    const edit = current.get(key), title = name + '.' + label(key);
    if (!edit) add(root, title + ': stored member removed.');
    else {
      const range = {start: edit.start, end: edit.openingEnd};
      if (member.tag !== edit.tag) add(range, title + ': stored member kind changed.');
      else if (member.declaredType !== edit.declaredType)
        add(range, `${title}: type changed from ${label(member.declaredType)} to ${label(edit.declaredType)}.`);
    }
  }
  for (const [key, member] of current) {
    if (!previous.has(key))
      add({start: member.start, end: member.openingEnd}, name + '.' + label(key) + ': stored member added.');
  }
  return {state: 'compared', hints};
}

module.exports = { compareDeclarations, maxSourceLength };
