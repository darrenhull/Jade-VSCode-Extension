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
  const text = '<Class name="Base"><JadeMethod name="work"/>' + method('own', '  self.work();') + '</Class>';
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
  return { document, position, project, target };
}

test('references return only confirmed local and inherited callers for the exact declaration', async t => {
  const { project, target } = await fixture(t);
  const result = await findSavedJoxReferences(project, target);
  assert.deepEqual(result.locations.map(({ origin, range }) => [origin.schema, origin.name, range.start.line, range.start.character]),
    [['Child', 'Child', 2, 7], ['Child', 'Child', 3, 2], ['Exact', 'Base', 2, 7]]);
  assert.equal(result.incomplete, true);
  assert.match(result.reason, /typed or dynamic/i);
});

test('the normal References provider and inline action navigate confirmed saved locations', async t => {
  const { document, position, project } = await fixture(t);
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
