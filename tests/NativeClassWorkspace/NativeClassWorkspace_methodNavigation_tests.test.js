'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { setup } = require('../NativeSourceWorkspace/fixtures/vscode.cjs');
const { NativeSourceWorkspace } = require('../../extension/src/NativeSourceWorkspace');
const { registerNativeClassWorkspaces } = require('../../extension/src/native-class-workspaces');

for (const style of ['escaped', 'cdata']) test(`inline method definition maps live ${style} source in the declaring JOX document`, async t => {
  const temp = await fs.realpath(os.tmpdir());
  const { version } = require('../../extension/package.json');
  const root = await fs.mkdtemp(path.join(temp, version + '-inline-method-navigation-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temp);
    await fs.rm(root, { recursive: true, force: true });
  });
  const dir = path.join(root, 'schemas', 'Ledger', 'types');
  await fs.mkdir(dir, { recursive: true });
  const child = path.join(dir, 'Widget.jox');
  const inherited = style === 'cdata';
  const owner = inherited ? 'Ancestor' : 'Widget';
  const file = inherited ? path.join(root, 'schemas', 'Base', 'types', 'Ancestor.jox') : child;
  if (inherited) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(child, '<Class name="Widget"><superclass name="Base::Ancestor"/></Class>');
  }
  const wrapping = body => '<Class name="' + owner + '"><JadeMethod name="run"><source>' + body + '</source></JadeMethod></Class>';
  await fs.writeFile(file, wrapping('run();\r\nbegin\r\n  original();\r\nend;'));
  const source = 'run();\r\nbegin\r\n  if count < 2 and greeting = "🙂" then doWork(); endif;\r\nend;';
  const xml = style === 'cdata' ? '<![CDATA[' + source + ']]>' : source.replace('<', '&lt;').replace('🙂', '&#x1F642;');
  const text = wrapping(xml);
  const f = setup();
  const fileUri = value => f.vscode.Uri.parse(pathToFileURL(value).href);
  const folder = { name: 'Ledger', uri: fileUri(root) };
  const document = { uri: fileUri(file), version: 7, isDirty: true, getText: () => text,
    save: () => assert.fail('Navigation must preserve unsaved edits.'), positionAt: offset => ({ offset }) };
  f.vscode.Uri.file = fileUri;
  f.vscode.workspace.workspaceFolders = [folder];
  f.vscode.workspace.getWorkspaceFolder = () => folder;
  f.vscode.workspace.openTextDocument = async uri => uri.toString() === document.uri.toString() ? document :
    { uri, getText: () => '<Class name="Widget"><superclass name="Base::Ancestor"/></Class>' };
  const workspace = new NativeSourceWorkspace({ vscode: f.vscode, client: f.client, configFor: () => ({}) });
  const project = workspace.project(folder);
  const calls = [];
  const classes = registerNativeClassWorkspaces(f.vscode, f.context, workspace, {
    navigateSavedMethod: async (action, input) => calls.push({ action, ...input })
  });
  t.after(() => { classes.provider.dispose(); workspace.dispose(); });
  await classes.openWorkingClass(project, { schema: 'Ledger', name: 'Widget' }, { member: { name: 'run', kind: 'method', inherited } });
  const panel = f.panels.at(-1);
  await panel.receive({ command: 'ready' });
  const listeners = new Set();
  panel.onDidChangeViewState = listener => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  const activate = () => {
    panel.active = true;
    for (const listener of [...listeners]) listener({ webviewPanel: panel });
  };
  const request = { command: 'editorNavigate', action: 'definition', uri: document.uri.toString(), version: document.version,
    owner, member: 'run', kind: 'method', offset: source.indexOf('doWork') };
  panel.visible = true;
  panel.active = false;
  const navigation = panel.receive(request);
  assert.equal(calls.length, 0);
  assert.equal(listeners.size, 1, 'A click can reach the webview before VS Code reports the pane active');
  activate();
  await navigation;
  assert.equal(listeners.size, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'definition');
  assert.equal(calls[0].document, document);
  assert.equal(calls[0].project, project);
  assert.equal(calls[0].position.offset, text.indexOf('doWork'));
  assert.equal(calls[0].isCurrent(), true);
  document.version++;
  assert.equal(calls[0].isCurrent(), false);
  await panel.receive(request);
  assert.equal(calls.length, 1);
  assert.match(panel.sent.at(-1).message, /changed.*navigate/i);

  panel.active = false;
  const currentRequest = { ...request, version: document.version };
  const first = panel.receive(currentRequest);
  const last = panel.receive({ ...currentRequest, offset: request.offset + 1 });
  assert.equal(listeners.size, 1, 'Only the newest request may wait for focus');
  activate();
  await Promise.all([first, last]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].position.offset, text.indexOf('doWork') + 1);

  panel.active = false;
  const pending = panel.receive(currentRequest);
  document.version++;
  activate();
  await pending;
  assert.equal(calls.length, 2, 'An edited document invalidates the waiting request');
  assert.equal(listeners.size, 0);

  panel.active = false;
  const hiddenRequest = { ...currentRequest, version: document.version };
  const hidden = panel.receive(hiddenRequest);
  panel.visible = false;
  for (const listener of [...listeners]) listener({ webviewPanel: panel });
  await hidden;
  await panel.receive(hiddenRequest);
  activate();
  assert.equal(calls.length, 2, 'A hidden pane cannot start or retain an activation wait');
  assert.equal(listeners.size, 0);
  assert.equal(document.isDirty, true);
  assert.equal(f.requests.length, 0);
});
