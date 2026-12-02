'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadSelectedJoxClass } = require('../../extension/src/selected-jox-class');
const { loadWorkingClassHierarchy } = require('../../extension/src/working-class-hierarchy');

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jade-working-hierarchy-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const save = async (name, source) => {
    const file = path.join(root, 'schemas', 'AppSchema', 'types', name + '.jox');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
    return file;
  };
  const base = await save('AppBase', '<Class name="AppBase"><superclass name="CoreClass"/><PrimAttribute name="fromDisk"/><JadeMethod name="run"><source>run();</source></JadeMethod></Class>');
  await save('Widget', '<Class name="Widget"><superclass name="AppBase"/><Constant name="localOnly"><source>7</source></Constant></Class>');
  const classes = [
    {oid:'1.1',schema:'AppSchema',name:'Widget',superclassOid:'1.2',system:false},
    {oid:'1.2',schema:'AppSchema',name:'AppBase',superclassOid:'2.1',system:false},
    {oid:'2.1',schema:'RootSchema',name:'CoreClass',superclassOid:'2.2',system:true},
    {oid:'2.2',schema:'RootSchema',name:'Object',superclassOid:null,system:true}
  ];
  const calls = [];
  const member = (owner, index, kind, name) => ({
    oid: '5.' + index, name, kind, access:'public', ownerOid:owner.oid, ownerSchema:owner.schema, ownerName:owner.name, system:owner.system,
  });
  const rows = {
    '1.1':[member(classes[0], 11, 'property', 'deletedFromSelected')],
    '1.2':[member(classes[1], 12, 'property', 'deletedFromDisk')],
    '2.1':[member(classes[2], 13, 'method', 'run'), member(classes[2], 14, 'property', 'nativeProperty')],
    '2.2':[member(classes[3], 15, 'constant', 'nativeConstant')]
  };
  function native({ownerOid='1.1', offset=0, limit=100} = {}) {
    calls.push(ownerOid);
    return {hierarchyVersion:1,readOnly:true,connectionEpoch:'epoch',snapshotId:'snapshot',classes,
      members:{ownerOid,offset,limit,total:rows[ownerOid].length,nextOffset:null,rows:rows[ownerOid].slice(offset,offset+limit)}};
  }
  const load = () => loadSelectedJoxClass(root, {}, {schema:'AppSchema',name:'Widget'});
  return {base, calls, classes, load, native, rows, save};
}

test('prefers the exact saved declarations and pages only the remaining Working owners', async t => {
  const {base, calls, load, native} = await setup(t);
  const hierarchy = await loadWorkingClassHierarchy(await load(), native);
  assert.deepEqual(calls, ['1.1','2.1','2.2']);
  assert.deepEqual(hierarchy.classes.map(({schema,name})=>schema+'::'+name),
    ['AppSchema::AppBase','RootSchema::CoreClass','RootSchema::Object']);
  assert.equal(hierarchy.classes[0].file, base);
  assert.deepEqual(hierarchy.classes[0].members.map(({name})=>name), ['fromDisk','run']);
  assert.equal(hierarchy.classes[1].file, undefined);
  assert.deepEqual(hierarchy.classes.slice(1).flatMap(c=>c.members.map(({name})=>name)), ['run','nativeProperty','nativeConstant']);
});

test('a changed saved superclass does not borrow unrelated deployed metadata', async t => {
  const {calls, load, native, save} = await setup(t);
  await save('Widget', '<Class name="Widget"><superclass name="LocalNew"/></Class>');
  const hierarchy = await loadWorkingClassHierarchy(await load(), native);
  assert.deepEqual(calls, ['1.1']);
  assert.deepEqual(hierarchy.classes, []);
  assert.equal(hierarchy.unavailable, 'LocalNew');
});

test('rejects member pages for another epoch or declaring class', async t => {
  const {load, native} = await setup(t);
  for (const field of ['connectionEpoch','ownerSchema']) {
    const snapshot = await load();
    await assert.rejects(loadWorkingClassHierarchy(snapshot, async args => {
      const response = native(args);
      if (args?.ownerOid) {
        if (field==='connectionEpoch') response.connectionEpoch='other';
        else response.members.rows[0]={...response.members.rows[0],ownerSchema:'Other'};
      }
      return response;
    }), /Working class hierarchy/);
  }
});
test('retains valid native pages across disk edits and rebuilds after reconnect', async t => {
  const {calls, load, native, save, classes, rows} = await setup(t);
  const working = {}, first = args => native(args);
  Object.assign(first, { cacheKey:'epoch-a/snapshot/1.1', isCurrent:() => true });
  classes[2] = {...classes[2],schema:'AppSchema',declaringSchema:'RootSchema',
    declaringName:'CoreClass',declaringOid:'2.9'};
  const initial = await loadWorkingClassHierarchy(await load(), first, {working});
  assert.equal(initial.classes[1].schema, 'RootSchema');
  assert.deepEqual(calls, ['1.1','2.1','2.2']);
  await save('AppBase','<Class name="AppBase"><superclass name="CoreClass"/><Constant name="savedNew"><source>41</source></Constant></Class>');
  const next = await loadWorkingClassHierarchy(await load(), first, {working});
  assert.deepEqual(calls, ['1.1','2.1','2.2']);
  assert.ok(next.classes[0].members.some(member => member.name==='savedNew'));
  assert.strictEqual(next.classes[1].members, initial.classes[1].members);
  first.isCurrent = () => false;
  await assert.rejects(loadWorkingClassHierarchy(await load(), first, {working}), /snapshot is stale/);
  const second = args => ({...native(args), connectionEpoch:'epoch-b'});
  second.cacheKey='epoch-b/snapshot/1.1';
  rows['2.1'][0] = {...rows['2.1'][0], name:'newNativeMethod'};
  const reconnected = await loadWorkingClassHierarchy(await load(), second, {working});
  assert.deepEqual(calls, ['1.1','2.1','2.2','1.1','2.1','2.2']);
  assert.equal(reconnected.classes[1].members[0].name,'newNativeMethod');
});
