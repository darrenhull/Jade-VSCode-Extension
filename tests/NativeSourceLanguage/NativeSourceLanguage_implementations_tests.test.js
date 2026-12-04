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

test('finds concrete saved reimplementations through the exact superclass chain', async t => {
  const f = await fixture(t);
  const method = (header, settings = '') =>
    `<JadeMethod name="work">${settings}<source>${header};${header.endsWith(' abstract') ? '' : ' begin end;'}</source></JadeMethod>`;
  const writeClass = (schema, name, base, body) => f.write(`${schema}/types/${name}`,
    `<Class name="${name}">${base ? `<superclass name="${base}"/>` : ''}${body}</Class>`);
  const signature = 'work(key: Integer; enabled: Boolean): Integer protected';
  const protectedAccess = '<access>protected</access>';
  await writeClass('Contracts', 'Base', '', method(signature + ' abstract', protectedAccess + '<abstract/>'));
  await writeClass('Foreign', 'Base', '', method(signature, protectedAccess));
  await writeClass('Foreign', 'Other', 'Base', method(signature, protectedAccess));
  await writeClass('Jobs', 'Mid', 'Base', method(signature + ' abstract', protectedAccess + '<abstract/>'));
  await writeClass('Jobs', 'One', 'Mid', method(signature, protectedAccess));
  await writeClass('Jobs', 'Two', 'Contracts::Base', method(signature, protectedAccess));
  await writeClass('Jobs', 'Inherited', 'One', '');
  const origin = await loadSelectedJoxClass(f.project.provider.root, {}, { schema: 'Contracts', name: 'Base' });
  const target = { origin, start: origin.text.indexOf('"work"') + 1 };
  const found = await findSavedJoxImplementations(f.project, target);
  assert.equal(found.incomplete, false);
  assert.deepEqual(found.locations.map(item => item.origin.name), ['One', 'Two']);
  for (const location of found.locations)
    assert.equal((await fs.readFile(location.origin.file, 'utf8')).slice(location.start, location.end), 'work');

  await writeClass('Jobs', 'WrongSignature', 'Base', method('work(): Integer protected', protectedAccess));
  await writeClass('Jobs', 'Unverified', 'UnknownBase', method(signature, protectedAccess));
  await writeClass('Jobs', 'Private', 'Base', method('work(key: Integer; enabled: Boolean): Integer', '<access>private</access>'));
  await writeClass('Jobs', 'Final', 'Base', method(signature + ' final', protectedAccess + '<final/>'));
  await writeClass('Jobs', 'CannotOverride', 'Final', method(signature, protectedAccess));
  await f.write('Jobs/types/Ambiguous', '<Class name="Ambiguous"><superclass name="Final"/>' +
    `<superclass name="Base"/>${method(signature, protectedAccess)}</Class>`);
  const partial = await findSavedJoxImplementations(f.project, target);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.locations.map(item => item.origin.name), ['Final', 'One', 'Two']);
});

test('local-only superclass methods are eligible within their schema and excluded across schemas', async t => {
  const f = await fixture(t);
  const method = '<JadeMethod name="work"><source>work(); begin end;</source></JadeMethod>';
  await f.write('Contracts/types/Base', '<Class name="Base"><JadeMethod name="work">' +
    '<subAccess>hidden</subAccess><source>work() subschemaHidden; begin end;</source></JadeMethod></Class>');
  await f.write('Contracts/types/Local', `<Class name="Local"><superclass name="Base"/>${method}</Class>`);
  await f.write('Jobs/types/Shadows', `<Class name="Shadows"><superclass name="Base"/>${method}</Class>`);
  const origin = await loadSelectedJoxClass(f.project.provider.root, {}, { schema: 'Contracts', name: 'Base' });
  const found = await findSavedJoxImplementations(f.project, { origin, start: origin.text.indexOf('"work"') + 1 });
  assert.equal(found.incomplete, true);
  assert.deepEqual(found.locations.map(item => item.origin.name), ['Local']);
});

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
  const source = '<JadeInterface name="IJob"><JadeInterfaceMethod name="execute"><source>execute();</source></JadeInterfaceMethod></JadeInterface>';
  await f.write('Contracts/types/IJob', source);
  const position = source.indexOf('execute();');
  await f.link('Jobs', 'Scheduler', 'runJob', 'IJob::execute');
  await f.link('Client', 'UnknownPackage', 'execute', 'Missing::IJob::execute');
  const notices = [], opened = [];
  let changeOnOpen = false;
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
      let text = await fs.readFile(uri.fsPath, 'utf8');
      if (changeOnOpen) text += '\n';
      return { uri, getText: range => range ?
        text.split(/\r?\n/)[range.start.line].slice(range.start.character, range.end.character) : text };
    } },
    window: { setStatusBarMessage: value => notices.push(value),
      showTextDocument: async (document, options) => opened.push({ document, options }) }
  };
  const language = registerNativeSourceLanguage(vscode, { subscriptions: [] }, { projectForUri: () => f.project });
  const document = { version: 1, uri: vscode.Uri.file(f.target.origin.file),
    getText: () => source, offsetAt: offset => offset, positionAt: offset => offset };
  const locations = await implementation.provideImplementation(document, position);
  assert.equal(locations.length, 1);
  assert.equal(path.basename(locations[0].uri.fsPath), 'Scheduler.jox');
  assert.match(notices.at(-1), /could not be verified/);
  await language.navigateSavedMethod('implementation', { document, position, project: f.project });
  assert.deepEqual(opened[0].options.selection, locations[0].range);

  const signature = '<source><![CDATA[work(): Integer;\r\nbegin\r\nreturn 1;\r\nend;]]></source>';
  await f.write('Contracts/types/Entry', '<Class name="Entry"><JadeMethod name="work">' + signature + '</JadeMethod></Class>');
  await f.write('Jobs/types/ConcreteEntry', '<Class name="ConcreteEntry"><superclass name="Entry"/><JadeMethod name="work">' +
    signature + '</JadeMethod></Class>');
  const base = await loadSelectedJoxClass(f.project.provider.root, {}, { schema: 'Contracts', name: 'Entry' });
  const baseDocument = { ...document, uri: vscode.Uri.file(base.file), getText: () => base.text };
  const basePosition = base.text.indexOf('work():');
  const overrides = await implementation.provideImplementation(baseDocument, basePosition);
  assert.deepEqual(overrides.map(item => path.basename(item.uri.fsPath)), ['ConcreteEntry.jox']);
  await language.navigateSavedMethod('implementation', { document: baseDocument, position: basePosition, project: f.project });
  assert.deepEqual(opened[1].options.selection, overrides[0].range);

  changeOnOpen = true;
  await language.navigateSavedMethod('implementation', { document, position, project: f.project });
  assert.equal(opened.length, 2);
  document.isDirty = true;
  assert.deepEqual(await implementation.provideImplementation(document, position), []);
  assert.equal(opened.length, 2);
});
