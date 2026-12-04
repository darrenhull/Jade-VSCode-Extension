'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { NativeSourceWorkspace } = require('../../extension/src/NativeSourceWorkspace');
const { setup } = require('./fixtures/vscode.cjs');

async function fixture(t) {
  const temporary = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporary, '0.23.21-alpha.24-instance-source-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const f = setup();
  const uri = file => ({ scheme: 'file', fsPath: file, toString: () => pathToFileURL(file).toString() });
  f.vscode.Uri.file = uri;
  f.vscode.workspace.workspaceFolders = [{ uri: uri(root), name: 'Inspection' }];
  const folder = f.vscode.workspace.workspaceFolders[0];
  const types = path.join(root, 'schemas', 'Pets', 'types');
  await fs.mkdir(types, { recursive: true });
  const file = path.join(types, 'Fish.jox');
  await fs.writeFile(file, '<Class name="Fish" />');
  const opened = [];
  f.vscode.workspace.openTextDocument = async resource => { opened.push(resource); return { uri: resource }; };
  const workspace = new NativeSourceWorkspace({ vscode: f.vscode, client: f.client,
    configFor: () => ({ workspaceRoots: [root] }), watchSources: false });
  const identify = { projectRoot: root, schema: 'Pets', className: 'Fish' };
  return { ...f, uri, root, file, folder, workspace, identify, opened };
}

test('instance source metadata probes one saved path, never reads JOX bodies or prepares projections', async t => {
  const f = await fixture(t);
  const read = t.mock.method(fs, 'open', () => assert.fail('Passive lookup read a JOX body'));
  const result = await f.workspace.sourceContext(f.identify);
  assert.deepEqual(result, { available: true, file: f.uri(f.file).toString(), dirty: false });
  assert.deepEqual(f.requests, []);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(f.workspace.projects.size, 0);
  assert.deepEqual(f.opened, []);
  assert.equal((await f.workspace.sourceContext({ ...f.identify, schema: 'Elsewhere' })).available, false);
  await assert.rejects(f.workspace.sourceContext({ ...f.identify, projectRoot: path.dirname(f.root) }), /originating Jade project/);
});

test('instance source points to the real saved file and keeps existing matching editor dirty state', async t => {
  const f = await fixture(t);
  const project = f.workspace.project(f.folder);
  const projection = { scheme: 'jade-source', toString: () => 'jade-source:fish-projection' };
  f.documents.push({ uri: projection, isDirty: true });
  project.files.documents.set(projection.toString(), { document: { entity: { qualifiedName: { schema: 'Pets', type: 'Fish' } } } });
  assert.equal((await f.workspace.sourceContext(f.identify)).dirty, true);
  f.documents[0].isDirty = false;
  f.documents.push({ uri: f.uri(f.file), isDirty: true });
  assert.equal((await f.workspace.sourceContext(f.identify)).dirty, true);
  const result = await f.workspace.openInspectedClass(f.identify);
  assert.equal(result.opened, true);
  assert.equal(f.opened[0].toString(), f.uri(f.file).toString());
  assert.equal(f.shown[0].uri.scheme, 'file');
  assert.deepEqual(f.requests, []);
});

test('explicit instance source verifies the selected JOX declaration before opening a file', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.file, '<Class name="WrongName" />');
  assert.equal((await f.workspace.sourceContext(f.identify)).available, true, 'Passive lookup must remain path-only');
  await assert.rejects(f.workspace.openInspectedClass(f.identify), /does not declare Pets::Fish/);
  assert.equal((await f.workspace.openInspectedClass({ ...f.identify, className: 'Missing' })).opened, false);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.requests, []);
});
