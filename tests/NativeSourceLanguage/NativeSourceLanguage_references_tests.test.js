'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { savedJoxMethodDefinition } = require('../../extension/src/saved-jox-method-definition');
const { findSavedJoxReferences } = require('../../extension/src/saved-jox-references');
const { registerNativeSourceLanguage } = require('../../extension/src/native-source-language');

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, '0.23.21-jox-references-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temp);
    await fs.rm(root, { recursive: true, force: true });
  });
  const schemaRoot = path.join(root, 'schemas');
  async function save(relative, text) {
    const file = path.join(schemaRoot, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
  }
  function method(name, code) {
    return '<JadeMethod name="' + name + '"><source><![CDATA[' + name + '();\r\nbegin\r\n' + code + '\r\nend;]]></source></JadeMethod>';
  }
  const text = '<Class name="Base"><JadeMethod name="work"><source>work(); begin end;</source></JadeMethod>' +
    method('own', '  self.work();') + '</Class>';
  const filename = await save('Exact/types/Base.jox', text);
  await save('Child.jox', '<Schema name="Child"><superschema name="Exact"/></Schema>');
  await save('Child/types/Child.jox', '<Class name="Child"><superclass name="Base"/>' +
    method('child', "  self.work();\r\n  work();\r\n  object.work();\r\n  // work();\r\n  write('work()');") + '</Class>');
  await save('Child/types/Override.jox', '<Class name="Override"><superclass name="Base"/><JadeMethod name="work"/>' +
    method('own', '  self.work();\r\n  work();') + '</Class>');
  await save('Other/types/Base.jox', '<Class name="Base"><JadeMethod name="work"/>' +
    method('own', '  self.work();') + '</Class>');
  await save('Other/types/Broken.jox', '<Class name="Broken">');
  const project = { provider: { root, config: {} } };
  const document = { uri: { scheme: 'file', fsPath: filename }, version: 1, getText: () => text,
    offsetAt: position => position, positionAt: position => position };
  const position = text.indexOf('name="work"') + 'name="'.length;
  const target = await savedJoxMethodDefinition(project, document, position, () => true);
  return { document, position: text.indexOf('work();'), project, target, save };
}

test('references return only confirmed local and inherited callers for the exact declaration', async t => {
  const { project, target } = await fixture(t);
  const result = await findSavedJoxReferences(project, target);
  assert.deepEqual(result.locations.map(({ origin, range }) => [origin.schema, origin.name, range.start.line, range.start.character]),
    [['Child', 'Child', 2, 7], ['Child', 'Child', 3, 2], ['Exact', 'Base', 2, 7]]);
  assert.equal(result.incomplete, true);
  assert.match(result.reason, /typed or dynamic/i);
});

function editorNavigation(project) {
  let provider;
  const notices = [], opened = [];
  const vscode = {
    languages: {
      registerReferenceProvider: (selector, value) => {
        assert.deepEqual(selector, { language: 'jade-jox', scheme: 'file' });
        provider = value;
      },
      registerDefinitionProvider() {}, registerCompletionItemProvider() {}, registerHoverProvider() {}, registerDocumentSymbolProvider() {}
    },
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    Range: class { constructor(startLine, startColumn, endLine, endColumn) {
      Object.assign(this, { startLine, startColumn, endLine, endColumn });
    } },
    Location: class { constructor(uri, range) { Object.assign(this, { uri, range }); } },
    workspace: { textDocuments: [], async openTextDocument(uri) {
      const value = await fs.readFile(uri.fsPath, 'utf8');
      return { uri, getText: () => value };
    } },
    ViewColumn: { Beside: -2 },
    window: { setStatusBarMessage: value => notices.push(value), showQuickPick: async choices => choices[0],
      showTextDocument: async (target, options) => opened.push({ target, options }) }
  };
  const language = registerNativeSourceLanguage(vscode, { subscriptions: [] }, {
    projectForUri: () => project, ensurePrepared: () => assert.fail('References must not prepare the whole project')
  });
  assert.ok(provider, 'Saved JOX must register standard Find All References');
  return { language, provider, notices, opened, vscode };
}

test('the normal References provider and inline action navigate confirmed saved locations', async t => {
  const { document, position, project } = await fixture(t);
  const { language, provider, notices, opened, vscode } = editorNavigation(project);
  const results = await provider.provideReferences(document, position, { includeDeclaration: false });
  assert.equal(results.length, 3);
  assert.match(notices.at(-1), /typed or dynamic/i);
  await language.navigateSavedMethod('references', { document, position, project });
  assert.equal(opened[0].target.uri.fsPath, results[0].uri.fsPath);
  assert.deepEqual(opened[0].options.selection, results[0].range);
  vscode.workspace.textDocuments.push({ uri: results[0].uri, getText: () => 'changed caller; same path' });
  const safeResults = await provider.provideReferences(document, position, {});
  assert.deepEqual(safeResults.map(location => location.uri.fsPath), [results.at(-1).uri.fsPath]);
  document.isDirty = true;
  assert.equal(await provider.provideReferences(document, position, {}), undefined);
  assert.equal(opened.length, 1);
});

test('references optionally include the exact declaration and cancel stale searches', async t => {
  const { project, target } = await fixture(t);
  const complete = await findSavedJoxReferences(project, target, { includeDeclaration: true });
  assert.equal(complete.locations.filter(location => location.origin.file === target.origin.file).length, 2);
  assert.ok(complete.locations.some(location => location.start === target.start && location.origin.file === target.origin.file));
  let checks = 0;
  const cancelled = await findSavedJoxReferences(project, target, { isCurrent: () => ++checks < 4 });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cancelled.locations, []);
});

test('interface references agree from a typed call and its exact saved declaration', async t => {
  const { project, save } = await fixture(t);
  const interfaceText = '<JadeInterface name="IWorker"><JadeInterfaceMethod name="work"/></JadeInterface>';
  const declarationFile = await save('Exact/types/IWorker.jox', interfaceText);
  await save('Other/types/IWorker.jox', interfaceText);
  const caller = (name, signature, body) => '<Class name="' + name + '"><JadeMethod name="caller"><source><![CDATA[' +
    'caller(' + signature + ');' + body + ']]></source></JadeMethod></Class>';
  const calls = caller('UsesWorker', 'worker: IWorker',
    '\r\nvars\r\n  local: IWorker;\r\nbegin\r\n  worker.work();\r\n  local.work();\r\n  object.worker.work();\r\n  object.work();\r\nend;');
  const callerFile = await save('Child/types/UsesWorker.jox', calls);
  await save('Other/types/UsesWorker.jox', calls);
  await save('Child/types/Qualified.jox', caller('Qualified', 'worker: Other::IWorker', ' begin worker.work(); end;'));
  await save('Child/types/Ambiguous.jox', caller('Ambiguous', 'worker: IWorker', ' vars worker: IWorker; begin worker.work(); end;'));
  const document = (file, text) => ({ uri: { scheme: 'file', fsPath: file }, version: 1, getText: () => text,
    offsetAt: position => position, positionAt: position => position });
  const callerDocument = document(callerFile, calls);
  const callPosition = calls.indexOf('worker.work()') + 'worker.'.length;
  for (const target of [
    await savedJoxMethodDefinition(project, document(declarationFile, interfaceText), interfaceText.indexOf('name="work"') + 6, () => true),
    await savedJoxMethodDefinition(project, callerDocument, callPosition, () => true)
  ]) {
    const result = await findSavedJoxReferences(project, target);
    assert.deepEqual(result.locations.map(item => [item.origin.file, item.range.start.line, item.range.start.character]),
      [[callerFile, 4, 9], [callerFile, 5, 8]]);
    assert.equal(result.incomplete, true);
    assert.match(result.reason, /dynamic/i);
  }
  const { language, provider, opened } = editorNavigation(project);
  const results = await provider.provideReferences(callerDocument, callPosition, { includeDeclaration: true });
  assert.deepEqual(results.map(result => result.uri.fsPath), [callerFile, callerFile, declarationFile]);
  await language.navigateSavedMethod('references', { document: callerDocument, position: callPosition, project });
  assert.equal(opened[0].target.uri.fsPath, callerFile);
  assert.deepEqual(opened[0].options.selection, results[0].range);
});
