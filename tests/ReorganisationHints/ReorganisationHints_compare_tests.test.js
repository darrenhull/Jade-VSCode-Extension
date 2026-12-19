'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compareDeclarations } = require('../../extension/src/reorganisation-hints');
const id = {schema:'Accounts', name:'Customer'};
const attribute = (name, type) => `<PrimAttribute name="${name}"><type name="${type}"/></PrimAttribute>`;
const source = ({parent='Object', type='String', method='write 1;', attributes=attribute('accountNumber', type)}={}) =>
  `<Class name="Customer"><superclass name="${parent}"/>${attributes}<JadeMethod name="run"><source>${method}</source></JadeMethod></Class>`;

test('changed type and superclass get informational ranges on the affected declarations', () => {
  const edited = source({parent:'Entity', type:'Integer'});
  const result = compareDeclarations(id, source(), edited);
  assert.equal(result.state, 'compared');
  assert.equal(result.hints.length, 2);
  assert.match(result.hints[0].message, /Accounts::Customer.*Object.*Entity/);
  assert.match(result.hints[1].message, /Accounts::Customer\.accountNumber.*String.*Integer/);
  assert.equal(edited.slice(result.hints[0].start,result.hints[0].end), '<superclass name="Entity"/>');
  assert.match(edited.slice(result.hints[1].start,result.hints[1].end), /^<PrimAttribute name="accountNumber">$/);
});
test('method-only edits, formatting and reverted declarations do not warn', () => {
  assert.deepEqual(compareDeclarations(id,source(),source({method:'write 2;'})).hints, []);
  assert.deepEqual(compareDeclarations(id,source(),source().replace('name="String"',' name = "String"')).hints, []);
  assert.deepEqual(compareDeclarations(id,source(),source()).hints, []);
});
test('reads additions/removals only from stored member categories', () => {
  const edited = source({attributes:attribute('customerCode','String')+'<Constant name="Status"><source>1</source></Constant>'});
  const {hints} = compareDeclarations(id,source(),edited);
  assert.equal(hints.length, 2);
  assert.match(hints[0].message, /accountNumber.*removed/);
  assert.match(hints[1].message, /customerCode.*added/);
});
test('missing, malformed, duplicate or differently named source is unknown, not clean', () => {
  for (const baseline of [undefined,'',source().replaceAll('Customer','Other'),source().slice(0,-10)]) {
    assert.equal(compareDeclarations(id,baseline,source()).state, 'unknown');
  }
  assert.equal(compareDeclarations(id,source(),source({attributes:attribute('d','String')+attribute('d','Integer')})).state,'unknown');
});
