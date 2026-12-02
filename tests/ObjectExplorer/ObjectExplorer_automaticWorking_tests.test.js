'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const { setup } = require('../../test/fixtures/object-ui.cjs');
const { registerNativeSourceExplorer } = require('../../extension/src/native-source-explorer');
const turn = () => new Promise(resolve => setImmediate(resolve));
const existing = (_document, _folder, config) => ({ ...config, sourceFormat: 'jox', workingMode: 'existing', server: 'singleUser' });
const stored = value => ({ get: async () => value, store: async () => assert.fail('Unexpected secret storage write'), delete: async () => {} });

test('visible Database Objects opens configured Existing Working once and loads its read-only catalogue', async t => {
  let targets = 0, finish;
  const target = new Promise(resolve => finish = resolve);
  const f = setup({ closeAutomatically: true, resolveConfig: existing, secretStorage: stored('{"anonymous":true}'),
    resolveInspectionTarget: async (config, selection) => {
      targets++;
      assert.equal(selection, 'working');
      await target;
      return config;
    } });
  t.after(async () => { finish(); await f.cleanup(); });
  await turn();
  assert.equal(targets, 0);
  assert.equal(f.configCalls.length, 0);
  const opening = f.setViewVisible(true);
  await turn();
  f.setViewVisible(false);
  const reopening = f.setViewVisible(true);
  finish();
  await Promise.all([opening, reopening]);
  assert.equal(targets, 1);
  assert.equal(f.clients.length, 1);
  assert.equal(f.sessionData[0].readOnly, true);
  assert.equal(f.sessionData[0].user, '');
  assert.equal(f.sessionData[0].password, '');
  assert.equal(f.prompts.length, 0);
  assert.equal(f.progressOperations.length, 0);
  assert.equal(f.errors.length, 0);
  assert.equal(f.clients[0].requests.filter(request => request.command === 'catalog').length, 1);
  const rows = await f.view.provider.getChildren();
  assert.ok(rows.some(row => row.name === 'Pets'));
});

test('a Database Objects view already visible at startup reuses stored inspection sign-on', async t => {
  const f = setup({ initiallyVisible: true, closeAutomatically: true, resolveConfig: existing,
    secretStorage: stored('{"user":"fixture-reader","password":"fixture-password"}') });
  t.after(() => f.cleanup());
  await turn();
  assert.equal(f.clients.length, 1);
  assert.equal(f.sessionData[0].user, 'fixture-reader');
  assert.equal(f.prompts.length, 0);
  assert.equal(f.progressOperations.length, 0);
});

test('opening the Jade sidebar connects the shared catalogue while Database Objects is hidden', async t => {
  const f = setup({ closeAutomatically: true, resolveConfig: existing, secretStorage: stored('{"anonymous":true}') });
  const context = { subscriptions: [] };
  t.after(async () => { for (const disposable of context.subscriptions) disposable.dispose(); await f.cleanup(); });
  const folder = f.vscode.workspace.workspaceFolders[0], project = { folder };
  let visible;
  const view = { visible: false, onDidChangeVisibility: listener => { visible = listener; return { dispose() {} }; }, dispose() {} };
  f.vscode.window.createTreeView = name => { assert.equal(name, 'jadeNative.classes'); return view; };
  const explorer = registerNativeSourceExplorer(f.vscode, context, {
    folders: () => [folder], project: () => project, ensurePrepared: () => assert.fail('Git indexing on view load')
  }, {});
  explorer.bindWorkingInspector(f.controller);
  assert.equal(f.view.visible, false);
  await visible({ visible: true });
  assert.equal(f.clients.length, 1);
  assert.ok(f.controller.workingCatalogue(folder), 'Object Explorer uses the shared connected catalogue');
  const [row] = await explorer.provider.getChildren();
  assert.deepEqual((await explorer.provider.getChildren(row)).map(schema => schema.label), ['Pets']);
  const requests = f.clients[0].requests;
  assert.ok(requests.every(request => request.command === 'catalog' && request.args.view === 'schemas'), 'Class pages remain lazy');
  await f.setViewVisible(true);
  assert.equal(f.clients.length, 1);
});

test('Scratch reuses the connected schema pages and reports no Working choices before connection', async t => {
  const f = setup({ closeAutomatically: true, resolveConfig: existing, secretStorage: stored('{"anonymous":true}'),
    catalogHandler: args => ({ readOnly: true, catalogueVersion: 1, snapshotId: 'schemas', view: args.view,
      rows: [{ name: args.offset ? 'Second' : 'First', oid: '9002.' + (args.offset + 1), total: 1 }],
      total: 2, offset: args.offset, next_offset: args.offset ? null : 1 }) });
  t.after(() => f.cleanup());
  const [folder] = f.vscode.workspace.workspaceFolders;
  assert.deepEqual(await f.controller.workingSchemaChoices(folder), []);
  await f.setViewVisible(true);
  const requests = f.clients[0].requests;
  const firstPageCalls = requests.length;
  assert.deepEqual(await f.controller.workingSchemaChoices(folder), ['First', 'Second']);
  assert.deepEqual(await f.controller.workingSchemaChoices(folder), ['First', 'Second']);
  assert.equal(requests.length, firstPageCalls + 1);
  assert.ok(requests.every(request => request.command === 'catalog' && request.args.view === 'schemas'));
});

test('opening the sidebar again reacquires inspection after an operation released it', async t => {
  const f = setup({ closeAutomatically: true, resolveConfig: existing, secretStorage: stored('{"anonymous":true}') });
  t.after(() => f.cleanup());
  await f.setViewVisible(true);
  await f.controller.releaseForOperation();
  assert.equal(f.clients.length, 1);
  assert.equal(f.controller.session.client, undefined);
  f.setViewVisible(false);
  await f.setViewVisible(true);
  assert.equal(f.clients.length, 2);
});

test('a rejected automatic sign-on remains quiet and does not retry or remove the saved choice', async t => {
  let removed = 0;
  const f = setup({ closeAutomatically: true, resolveConfig: existing, authentication: true,
    secretStorage: { ...stored('{"anonymous":true}'), delete: async () => { removed++; } } });
  t.after(() => f.cleanup());
  await f.setViewVisible(true);
  f.setViewVisible(false);
  await f.setViewVisible(true);
  assert.equal(f.clients.length, 1);
  assert.equal(f.controller.session.client, undefined);
  assert.equal(removed, 0);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.errors.length, 0);
  assert.match(f.view.message, /Access denied/);
});

for (const mode of ['no saved choice', 'source-backed', 'Source selected', 'ambiguous project']) {
  test('automatic inspection leaves the view disconnected for ' + mode, async t => {
    let targets = 0;
    const f = setup({ resolveConfig: mode === 'source-backed' ? undefined : existing,
      secretStorage: stored(mode === 'no saved choice' ? undefined : '{"anonymous":true}'),
      resolveInspectionTarget: () => { targets++; } });
    t.after(() => f.cleanup());
    if (mode === 'Source selected') await f.commands.get('jadeNative.selectInspectionDatabase')();
    if (mode === 'ambiguous project') f.vscode.workspace.workspaceFolders.push({ name: 'Other', uri: f.vscode.Uri.file(path.join(f.root, 'other')) });
    await f.setViewVisible(true);
    assert.equal(targets, 0);
    assert.equal(f.clients.length, 0);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.progressOperations.length, 0);
  });
}

test('automatic inspection tries each Working configuration once and honors a manual disconnect', async t => {
  let database;
  const f = setup({ closeAutomatically: true, secretStorage: stored('{"anonymous":true}'),
    resolveConfig: (doc, folder, config) => ({ ...existing(doc, folder, config), databasePath: database || config.databasePath }) });
  t.after(() => f.cleanup());
  await f.setViewVisible(true);
  assert.equal(f.clients.length, 1);
  await f.changeConfiguration({ affectsConfiguration: () => true });
  await turn();
  assert.equal(f.clients.length, 1, 'An unrelated settings event reused the same automatic configuration');
  database = path.join(f.root, 'changed-working');
  await f.changeConfiguration({ affectsConfiguration: () => true });
  await turn();
  assert.equal(f.clients.length, 2);
  await f.commands.get('jadeNative.disconnectObjects')();
  f.setViewVisible(false);
  await f.setViewVisible(true);
  database = path.join(f.root, 'another-working');
  await f.changeConfiguration({ affectsConfiguration: () => true });
  await turn();
  assert.equal(f.clients.length, 2);
  assert.equal(f.controller.session.client, undefined);
});
