'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findSavedJoxImplementations } = require('../../extension/src/saved-jox-implementations');
const { loadSelectedJoxClass } = require('../../extension/src/selected-jox-class');
const { registerNativeSourceLanguage } = require('../../extension/src/native-source-language');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), '0.23.21-jox-implementations-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(name, text) {
    const file = path.join(root, 'schemas', name + '.jox');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const schema = (name, base = 'RootSchema') => write(name, `<Schema name="${name}"><superschema name="${base}"/></Schema>`);
  const iface = name => '<JadeInterface name="' + name + '"><JadeInterfaceMethod name="execute"/></JadeInterface>';
  const link = (schema, name, concrete, mapping) => write(`${schema}/types/${name}`,
    `<Class name="${name}"><implementedInterfaces><JadeInterface name="IJob"/></implementedInterfaces>
  <superclass name="Object"/><JadeMethod name="${concrete}"><interfaceImplements>
    <JadeInterfaceMethod name="${mapping}"/>
  </interfaceImplements></JadeMethod></Class>`);
  for (const [name, base] of [['Contracts'], ['Jobs', 'Contracts'], ['Foreign'], ['Client']]) await schema(name, base);
  await write('Contracts/types/IJob', iface('IJob'));
  await write('Foreign/types/IJob', iface('IJob'));
  const project = { provider: { root, config: {} } };
  const origin = await loadSelectedJoxClass(root, {}, { schema: 'Contracts', name: 'IJob' });
  const target = { origin, start: origin.text.indexOf('execute') };
  return { project, target, write, link };
}

test('returns renamed explicit maps, including exported package bindings, and filters unrelated same-name types', async t => {
  const f = await fixture(t);
  await f.link('Jobs', 'Scheduler', 'runJob', 'IJob::execute');
  await f.link('Foreign', 'Noise', 'execute', 'IJob::execute');
  await f.link('Client', 'Endpoint', 'handleRequest', 'Alias::IJob::execute');
  await f.write('Jobs/types/Unmapped', '<Class name="Unmapped"><JadeMethod name="execute"/></Class>');
  await f.write('Client/packages/Alias', '<JadeImportedPackage name="Alias"><exportedPackage name="Contracts::Public"/></JadeImportedPackage>');
  await f.write('Contracts/packages/Public', '<JadeExportedPackage name="Public"><JadeExportedInterface name="IJob"/></JadeExportedPackage>');
  const result = await findSavedJoxImplementations(f.project, f.target);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.locations.map(item => item.origin.name).sort(), ['Endpoint', 'Scheduler']);
  for (const location of result.locations) {
    const text = await fs.readFile(location.origin.file, 'utf8');
    const expected = location.origin.name === 'Scheduler' ? 'runJob' : 'handleRequest';
    assert.equal(text.slice(location.start, location.end), expected);
    assert.equal(text.split(/\r?\n/)[location.range.start.line].slice(location.range.start.character,
      location.range.end.character), expected);
  }
});

test('missing package data and duplicate mappings are partial, and cancelled work publishes no locations', async t => {
  const f = await fixture(t);
  await f.link('Jobs', 'Scheduler', 'runJob', 'IJob::execute');
  await f.link('Client', 'UnknownPackage', 'execute', 'Missing::IJob::execute');
  await f.write('Contracts/types/Duplicated', `<Class name="Duplicated">
    <JadeMethod name="first"><interfaceImplements><JadeInterfaceMethod name="IJob::execute"/></interfaceImplements></JadeMethod>
    <JadeMethod name="second"><interfaceImplements><JadeInterfaceMethod name="IJob::execute"/></interfaceImplements></JadeMethod>
  </Class>`);
  const result = await findSavedJoxImplementations(f.project, f.target);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.locations.map(item => item.origin.name), ['Scheduler']);
  let checks = 0;
  const stopped = await findSavedJoxImplementations(f.project, f.target, { isCurrent: () => ++checks < 5 });
  assert.deepEqual(stopped, { locations: [], incomplete: true, cancelled: true });
});

test('standard and inline Go to Implementation share the saved declaration and exact method range', async t => {
  const f = await fixture(t);
  await f.link('Jobs', 'Scheduler', 'runJob', 'IJob::execute');
  await f.link('Client', 'UnknownPackage', 'execute', 'Missing::IJob::execute');
  const notices = [], opened = [];
  let implementation;
  const vscode = {
    languages: {
      registerImplementationProvider(selector, provider) {
        assert.deepEqual(selector, { language: 'jade-jox', scheme: 'file' });
        implementation = provider;
      },
      registerDefinitionProvider() {}, registerCompletionItemProvider() {},
      registerHoverProvider() {}, registerDocumentSymbolProvider() {}
    },
    Location: class { constructor(uri, range) { Object.assign(this, { uri, range }); } },
    Range: class { constructor(line, character, endLine, endCharacter) {
      this.start = { line, character }; this.end = { line: endLine, character: endCharacter };
    } },
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    ViewColumn: { Beside: -2 },
    workspace: { textDocuments: [], async openTextDocument(uri) {
      const text = await fs.readFile(uri.fsPath, 'utf8');
      return { uri, getText: range => text.split(/\r?\n/)[range.start.line].slice(range.start.character, range.end.character) };
    } },
    window: { setStatusBarMessage: value => notices.push(value),
      showTextDocument: async (document, options) => opened.push({ document, options }) }
  };
  const language = registerNativeSourceLanguage(vscode, { subscriptions: [] }, { projectForUri: () => f.project });
  const document = { version: 1, uri: vscode.Uri.file(f.target.origin.file),
    getText: () => f.target.origin.text, offsetAt: offset => offset, positionAt: offset => offset };
  const locations = await implementation.provideImplementation(document, f.target.start);
  assert.equal(locations.length, 1);
  assert.equal(path.basename(locations[0].uri.fsPath), 'Scheduler.jox');
  assert.match(notices.at(-1), /could not be verified/);
  await language.navigateSavedMethod('implementation', { document, position: f.target.start, project: f.project });
  assert.deepEqual(opened[0].options.selection, locations[0].range);
  document.isDirty = true;
  assert.deepEqual(await implementation.provideImplementation(document, f.target.start), []);
  assert.equal(opened.length, 1);
});
