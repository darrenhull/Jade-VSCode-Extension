'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { registerNativeSourceTesting } = require('../../extension/src/native-source-testing');
const { setup } = require('../NativeSourceWorkspace/fixtures/vscode.cjs');

test('Testing leaves open their qualified Test Workspace and run only that method', async () => {
  const f = setup({ testing: true });
  const makeEntity = klass => ({
    id: klass, kind: 'method', name: 'doesWork', file: '/project/schemas/Example/types/' + klass + '.jox',
    qualifiedName: { schema: 'Example', type: klass, member: 'doesWork' },
    testIdentity: { schema: 'Example', class: klass, method: 'doesWork' }
  });
  const entities = ['FirstTests', 'SecondTests'].map(makeEntity);
  const project = { folder: f.folder, provider: { snapshot: {}, config: {}, query: () => ({ items: entities, nextOffset: null }) } };
  const calls = [];
  const workspace = {
    folders: () => [f.folder], project: () => project, ensurePrepared: () => assert.fail('Selecting a test prepared Git source'),
    executeBatch: async (_project, command, batches) => {
      calls.push([command, batches]);
      return [{ qualifiedBatch: true, result: { passed: true, report: { results: [{ ...entities[1].testIdentity, status: 'passed' }] } } }];
    }
  };
  const testing = registerNativeSourceTesting(f.vscode, f.context, workspace);
  const root = await testing.discover({ prepare: false });
  const items = [];
  root.children.forEach(item => items.push(item));
  assert.ok(items.every(item => item.uri.scheme === 'jade-test'));
  assert.notEqual(items[0].uri.toString(), items[1].uri.toString());
  f.commands.set('vscode.openWith', (...args) => calls.push(args));
  await f.commands.get('jadeNative.openTestWorkspace')({ id: items[1].id });
  assert.deepEqual(calls.shift().slice(0, 2), [items[1].uri, 'jade.testWorkspace']);
  const provider = f.editors.get('jade.testWorkspace');
  const document = await provider.openCustomDocument(items[1].uri);
  const messages = [];
  let receive, close;
  const panel = {
    webview: { cspSource: 'test:', asWebviewUri: uri => uri, postMessage: async message => messages.push(message),
      onDidReceiveMessage: listener => { receive = listener; return { dispose() {} }; } },
    onDidDispose: listener => { close = listener; }
  };
  await provider.resolveCustomEditor(document, panel);
  await receive({ command: 'run' });
  assert.deepEqual(calls[0][1][0].testIdentities, [entities[1].testIdentity]);
  assert.ok(messages.some(message => message.result?.status === 'passed'));
  assert.match(panel.webview.html, /SecondTests/);
  assert.match(panel.webview.html, /method-editor\.js/);
  assert.doesNotMatch(panel.webview.html, /unsafe-inline/);
  close();
  testing.controller.items.delete(root.id);
  messages.length = 0;
  await provider.resolveCustomEditor(document, panel);
  await receive({ command: 'ready' });
  assert.ok(messages.some(message => message.result?.status === 'passed'), 'A restored selection retains its outcome');
  assert.match(panel.webview.html, /SecondTests/);
  close();
});
