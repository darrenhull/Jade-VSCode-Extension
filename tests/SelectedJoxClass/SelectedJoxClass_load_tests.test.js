'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadSelectedJoxClass } = require('../../extension/src/selected-jox-class');

const jox = `<Class name="Widget">
  <superclass name="Object"/>
  <PrimAttribute name="amount"><type name="Integer"/><access>protected</access></PrimAttribute>
  <Constant name="Allowance"><source>20 &lt; 30</source><type name="Boolean"/></Constant>
  <JadeMethod name="value">
    <source><![CDATA[value(): Integer;
begin
  return 10;
end;
]]></source>
    <ReturnType><type name="Integer"/></ReturnType>
  </JadeMethod>
  <JadeMethod name="second"><source>second() typeMethod;</source><typeMethod/></JadeMethod>
  <unsupported><Constant name="notAMember"/></unsupported>
</Class>
`.replace(/\n/g, '\r\n');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jade-selected-jox-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.git'));
  async function write(schema, text, directory = 'schemas') {
    const file = path.join(root, directory, schema, 'types', 'Widget.jox');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
  }
  return { root, write };
}

test('loads only the selected qualified saved class, with typed members and exact raw offsets', async t => {
  const { root, write } = await fixture(t);
  await write('Unrelated', '<invalid xml');
  const file = await write('Ledger', jox);
  const snapshot = await loadSelectedJoxClass(root, {}, { schema: 'Ledger', name: 'Widget' });
  assert.equal(snapshot.file, file);
  assert.equal(snapshot.superclass, 'Object');
  assert.deepEqual(snapshot.members.map(({ kind, name }) => [kind, name]), [
    ['property', 'amount'], ['constant', 'Allowance'], ['method', 'value'], ['typeMethod', 'second'],
  ]);
  const [property, constant, method] = snapshot.members;
  assert.match(property.detail, /Integer/);
  assert.equal(constant.text, '20 < 30');
  assert.match(method.text, /return 10;/);
  for (const member of [property, constant, method])
    assert.match(jox.slice(member.start, member.end), new RegExp('name="' + member.name + '"'));
  assert.match(jox.slice(method.sourceStart, method.sourceEnd), /return 10;/);
  await fs.writeFile(file, jox.replace('return 10;', 'return 12;'));
  assert.match((await loadSelectedJoxClass(root, {}, { schema: 'Ledger', name: 'Widget' })).members[2].text, /return 12;/);
});

test('respects the explicit repository-relative schema path for a nested workspace', async t => {
  const { root, write } = await fixture(t);
  const file = await write('Ledger', jox, 'app/schemas');
  const project = path.join(root, 'app');
  assert.equal((await loadSelectedJoxClass(project, { schemaPath: 'app/schemas', workspaceRoots: [project] },
    {schema: 'Ledger', name: 'Widget'})).file, file);
});

test('refuses a missing, wrong-case, mismatched, malformed or redirected saved declaration', async t => {
  const { root, write } = await fixture(t);
  const target = { schema: 'Ledger', name: 'Widget' };
  await write('Ledger', jox.replace('name="Widget"', 'name="Different"'));
  await assert.rejects(loadSelectedJoxClass(root, {}, target), /does not declare Ledger::Widget/);
  await write('Ledger', '<!DOCTYPE Class>' + jox);
  await assert.rejects(loadSelectedJoxClass(root, {}, target), /DOCTYPE/);
  await write('Ledger', jox);
  await assert.rejects(loadSelectedJoxClass(root, {}, { ...target, name: 'widget' }), /No saved JOX|does not declare/);
  await assert.rejects(loadSelectedJoxClass(root, {}, { ...target, schema: '..' }), /invalid/i);
  await assert.rejects(loadSelectedJoxClass(root, {}, { ...target, schema: 'Missing' }), /No saved JOX/);
  const unrelated = path.join(root, 'outside');
  await fs.mkdir(unrelated);
  await fs.symlink(unrelated, path.join(root, 'schemas', 'Redirect'), 'junction');
  await assert.rejects(loadSelectedJoxClass(root, {}, { ...target, schema: 'Redirect' }), /redirect/i);
});
test('follows saved schema ancestry for an empty application class without matching an unrelated schema', async t => {
  const { root } = await fixture(t);
  const save = async (file, text) => {
    const target = path.join(root, 'schemas', file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
    return target;
  };
  await save('App.jox', '<Schema name="App"><superschema name="Platform"/></Schema>');
  await save('Platform.jox', '<Schema name="Platform"><superschema name="RootSchema"/></Schema>');
  await save('App/types/App.jox', '<Class name="App"><superclass name="AppBase"/></Class>');
  const parent = await save('Platform/types/AppBase.jox', '<Class name="AppBase"><superclass name="Object"/><ExternalPrimAttribute name="enabled"><type name="Boolean"/></ExternalPrimAttribute><JadeMethod name="run"><source>run();</source></JadeMethod><Constant name="Version"><source>12</source></Constant></Class>');
  await save('Unrelated/types/AppBase.jox', '<incorrect/>');
  const { loadSavedSuperclasses } = require('../../extension/src/selected-jox-class');
  const snapshot = await loadSelectedJoxClass(root, {}, { schema: 'App', name: 'App' });
  const ancestors = await loadSavedSuperclasses(snapshot);
  assert.deepEqual(ancestors.classes.map(({schema,name,file}) => [schema,name,file]), [['Platform','AppBase',parent]]);
  assert.deepEqual(ancestors.classes[0].members.map(({kind,name}) => [kind,name]), [
    ['property','enabled'], ['method','run'], ['constant','Version'],
  ]);
  assert.equal(ancestors.unavailable, 'Object');
});

test('handles qualified superclass and detects a saved inheritance cycle', async t => {
  const { root, write } = await fixture(t);
  await write('Ledger', '<Class name="Widget"><superclass name="Other::Widget"/></Class>');
  await write('Other', '<Class name="Widget"><superclass name="Ledger::Widget"/></Class>');
  const { loadSavedSuperclasses } = require('../../extension/src/selected-jox-class');
  await assert.rejects(loadSavedSuperclasses(await loadSelectedJoxClass(root, {}, {schema:'Ledger', name:'Widget'})), /inheritance cycle/i);
});
