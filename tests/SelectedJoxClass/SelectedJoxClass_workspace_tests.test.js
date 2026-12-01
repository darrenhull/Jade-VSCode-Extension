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
  const document = { uri: file(filename), isDirty: false, getText: () => text, positionAt: offset => offset };
  const replies = [], calls = [];
  let provider, dispatch, shown;
  const panel = { active: true, webview: { asWebviewUri: value => value, postMessage: value => (replies.push(value), true),
    onDidReceiveMessage: message => (dispatch = message, { dispose() {} }) }, onDidDispose() { return {dispose() {}}; } };
  const vscode = {
    Uri: { file, joinPath: (uri, ...segments) => file(path.join(uri.fsPath, ...segments)) },
    workspace: { getWorkspaceFolder: () => folder, openTextDocument: async () => document },
    commands: { executeCommand: async (...args) => { calls.push(args); if (args[0] === 'vscode.openWith') await provider.resolveCustomTextEditor(document, panel); } },
    window: { registerCustomEditorProvider(_type, adapter) { provider = adapter; return { dispose() {} }; },
      showTextDocument(_document, options) { shown = options; } },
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
});
