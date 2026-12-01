'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerNativeClassWorkspaces } = require('../../extension/src/native-class-workspaces');

test('opens a selected Working class on its raw saved file with members and source navigation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jade-selected-view-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'schemas', 'Ledger', 'types', 'Widget.jox');
  const text = '<Class name="Widget"><PrimAttribute name="count"/><JadeMethod name="run"><source>run();</source></JadeMethod><Constant name="Example"><source>23</source></Constant></Class>';
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, text);
  const file = file => ({ scheme: 'file', fsPath: file, toString: () => pathToFileURL(file).href });
  const folder = { uri: file(root), name: 'test-project' };
  const project = { folder, provider: { config: {}, root, binding() { assert.fail('Selected Working source prepared the native catalogue'); } } };
  const doc = (filename, text) => ({ uri: file(filename), isDirty: false, getText: () => text, positionAt: offset => offset });
  const document = doc(filename, text), documents = new Map([[filename, document]]);
  const replies = [], calls = [];
  let provider, dispatch, shown;
  const panel = { active: true, webview: { asWebviewUri: value => value, postMessage: value => (replies.push(value), true),
    onDidReceiveMessage: message => (dispatch = message, { dispose() {} }) }, onDidDispose() { return {dispose() {}}; } };
  const vscode = {
    Uri: { file, joinPath: (uri, ...segments) => file(path.join(uri.fsPath, ...segments)) },
    workspace: { getWorkspaceFolder: () => folder, openTextDocument: async uri => documents.get(uri.fsPath) },
    commands: { executeCommand: async (...args) => { calls.push(args); if (args[0] === 'vscode.openWith') await provider.resolveCustomTextEditor(documents.get(args[1].fsPath), panel); } },
    window: { registerCustomEditorProvider(_type, adapter) { provider = adapter; return { dispose() {} }; },
      showTextDocument(document, options) { shown = { ...options, document }; } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
  };
  const context = { subscriptions: [], extensionUri: folder.uri };
  const workspace = { project: () => project, recover() { assert.fail('Selected JOX called native recovery'); } };
  const classWorkspaces = registerNativeClassWorkspaces(vscode, context, workspace);
  const opened = await classWorkspaces.openWorkingClass(project, { schema: 'Ledger', name: 'Widget' });
  assert.equal(opened.uri, file(filename).toString());
  assert.equal(calls[0][1].fsPath, filename);
  await dispatch({ command: 'ready' });
  const snapshot = replies.find(reply => reply.command === 'workspace').snapshot;
  assert.deepEqual(snapshot.groups.map(group => group.label), ['Properties', 'Methods', 'Constants']);
  const method = snapshot.groups[1].items[0];
  await dispatch({ command: 'select', id: method.id });
  const preview = replies.findLast(reply => reply.command === 'editorSnapshot');
  assert.equal(preview.snapshot.text, 'run();');
  assert.equal(preview.snapshot.readOnly, true);
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown.selection.start, text.indexOf('run();'));
  assert.equal(classWorkspaces.activeDocument(), document);

  const child = path.join(root, 'schemas', 'Ledger', 'types', 'App.jox');
  const shell = '<Class name="App"><superclass name="Widget"/></Class>';
  await fs.writeFile(child, shell);
  documents.set(child, doc(child, shell));
  await classWorkspaces.openWorkingClass(project, { schema: 'Ledger', name: 'App' });
  await dispatch({ command: 'ready' });
  const inherited = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(inherited.state.includeInherited, true);
  assert.deepEqual(inherited.groups.map(group => group.label), ['Properties', 'Methods', 'Constants']);
  const inheritedMethod = inherited.groups[1].items[0];
  assert.equal(inheritedMethod.declaringClass, 'Widget');
  assert.equal(inheritedMethod.inherited, true);
  await dispatch({ command: 'select', id: inheritedMethod.id });
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown.document, document);
  assert.equal(shown.selection.start, text.indexOf('run();'));

  const mixed = text.replace('<PrimAttribute', '\r\n  <PrimAttribute')
    .replace('<JadeMethod', '\n  <JadeMethod').replace('</Class>', '\r\n</Class>');
  await fs.writeFile(filename, mixed);
  for (const eol of ['\n', '\r\n']) {
    const normalized = doc(filename, mixed.replace(/\r\n|\n/g, eol));
    documents.set(filename, normalized);
    shown = undefined;
    await dispatch({ command: 'openDeclaring' });
    assert.equal(shown?.document, normalized);
    assert.equal(shown.selection.start.line, 2);
    assert.equal(shown.selection.start.character, '  <JadeMethod name="run"><source>'.length);
    assert.equal(shown.selection.end.line, 2);
    assert.equal(shown.selection.end.character, '  <JadeMethod name="run"><source>run();'.length);
  }

  const altered = doc(filename, mixed.replace('run();', 'rún();'));
  documents.set(filename, altered);
  shown = undefined;
  await dispatch({ command: 'openDeclaring' });
  assert.equal(shown, undefined);
  assert.match(replies.at(-1).message, /decoded the saved JOX differently/);
  altered.isDirty = true;
  await dispatch({ command: 'openDeclaring' });
  assert.equal(shown.document, altered);
  assert.equal(shown.selection, undefined);
  await dispatch({ command: 'filter', kind: 'property', includeInherited: false });
  const localOnly = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(localOnly.total, 0);
  assert.equal(localOnly.emptyTitle, 'No members declared in this saved class');
  await dispatch({ command: 'filter', kind: 'property', includeInherited: true });
  await dispatch({ command: 'search', query: 'unmatched' });
  const filtered = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(filtered.total, 0);
  assert.equal(filtered.emptyTitle, 'No members match these filters');
});
