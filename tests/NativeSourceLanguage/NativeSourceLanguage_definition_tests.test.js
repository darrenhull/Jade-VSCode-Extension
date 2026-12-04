'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { registerNativeSourceLanguage } = require('../../extension/src/native-source-language');

const source = [
  '<Class name="Widget">',
  '<JadeMethod id="16" name="start"><source><![CDATA[start();',
  'begin',
  '  self.act();',
  '  // self.act();',
  "  write('self.act()');",
  '  other.self.act();',
  '  other.act();',
  '  self.inherited();',
  'end;]]></source></JadeMethod>',
  '<JadeMethod name="act"><source>act(); begin end;</source></JadeMethod>',
  '</Class>'
].join('\n');

async function fixture(t, text = source) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, '0.23.21-jox-definition-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temp);
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'schemas', 'ExactSchema', 'types', 'Widget.jox');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  const providers = [], messages = [], opened = [], project = { provider: { root, config: {} } };
  const document = {
    uri: { scheme: 'file', fsPath: file }, version: 1, isDirty: false, getText: () => text,
    offsetAt: value => value, positionAt: value => value
  };
  const vscode = {
    languages: {
      registerDefinitionProvider: (selector, provider) => { providers.push({ selector, provider }); },
      registerCompletionItemProvider() {}, registerHoverProvider() {}, registerDocumentSymbolProvider() {}
    },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    Location: class { constructor(uri, range) { Object.assign(this, { uri, range }); } },
    ViewColumn: { Beside: -2 },
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    workspace: { textDocuments: [], async openTextDocument(uri) {
      const text = await fs.readFile(uri.fsPath, 'utf8');
      return { uri, getText: () => text };
    } },
    window: { setStatusBarMessage: message => { messages.push(message); },
      showTextDocument: async (document, options) => opened.push({ document, options }) }
  };
  const navigation = registerNativeSourceLanguage(vscode, { subscriptions: [] }, {
    projectForUri: () => project,
    ensurePrepared: () => { throw Error('Unexpected whole-project preparation'); }
  });
  const raw = providers.find(({ selector }) => selector.language === 'jade-jox' && selector.scheme === 'file');
  assert.ok(raw, 'Raw .jox must have a Definition provider');
  return { file, raw: raw.provider, document, navigation, messages, opened, project, vscode };
}

test('raw JOX Definition opens the same schema-qualified saved declaration from self or its own header', async t => {
  const { raw, document } = await fixture(t);
  const declaration = source.lastIndexOf('name="act"') + 'name="'.length;
  for (const offset of [source.indexOf('self.act(') + 'self.'.length, declaration]) {
    const location = await raw.provideDefinition(document, offset);
    assert.equal(location.uri, document.uri);
    assert.deepEqual({ ...location.range }, { start: declaration, end: declaration + 'act'.length });
  }
});

test('the source signature name resolves through escaped JOX and CDATA in both editor routes', async t => {
  for (const header of [
    '<![CDATA[// start in a comment\r\n  start(value: Integer);',
    '// start &lt; comment\r\n  &#115;tart(value: Integer);'
  ]) {
    const text = source.replace('<![CDATA[start();', header).replace('end;]]></source>', header.startsWith('<!') ? 'end;]]></source>' : 'end;</source>');
    const { raw, document, navigation, project, opened } = await fixture(t, text);
    const position = text.indexOf('tart(value');
    const start = text.indexOf('name="start"') + 'name="'.length;
    const result = await raw.provideDefinition(document, position);
    assert.equal(result.uri, document.uri);
    assert.deepEqual({ ...result.range }, { start, end: start + 'start'.length });
    await navigation.navigateSavedMethod('definition', { document, position, project });
    assert.deepEqual(opened[0].options.selection, result.range);
    for (const marker of ['start in a comment', 'start &lt;', 'value: Integer', 'Integer);']) {
      const other = text.indexOf(marker);
      if (other >= 0) assert.equal(await raw.provideDefinition(document, other), undefined);
    }
  }
});

test('escaped JOX and inline navigation select the exact declaration without changing the document', async t => {
  const escaped = source.replace('<![CDATA[', '').replace(']]>', '')
    .replace('  self.act();', '  if count &lt; 2 and greeting = &apos;&#x1F642;&apos; then self.act(); endif;');
  const { raw, document, navigation, project, opened } = await fixture(t, escaped);
  const position = escaped.indexOf('self.act(') + 'self.'.length;
  const location = await raw.provideDefinition(document, position);
  assert.equal(location.range.start, escaped.lastIndexOf('name="act"') + 'name="'.length);
  await navigation.navigateSavedMethod('definition', { document, position, project, isCurrent: () => true });
  assert.deepEqual(opened, [{ document, options: { selection: location.range, viewColumn: -2 } }]);
  await navigation.navigateSavedMethod('definition', { document, position, project, isCurrent: () => false });
  assert.equal(opened.length, 1);
});

test('raw JOX Definition never guesses at comments, foreign receivers or missing local methods', async t => {
  const { raw, document, navigation, project, messages } = await fixture(t);
  for (const item of ['// self.act', "write('self.act", 'other.self.act', 'other.act', 'self.inherited']) {
    const method = item.split('.').at(-1);
    const offset = source.indexOf(item) + item.lastIndexOf(method);
    assert.equal(await raw.provideDefinition(document, offset), undefined, item);
  }
  await navigation.navigateSavedMethod('references', { document, project, position: source.indexOf('self.act(') + 'self.'.length });
  assert.match(messages.at(-1), /typed or dynamic/i);
  document.isDirty = true;
  assert.equal(await raw.provideDefinition(document, source.indexOf('self.act(') + 'self.'.length), undefined);
  assert.match(messages.at(-1), /saved JOX.*unsaved/i);
});

test('raw JOX Definition leaves a stale or cancellation-invalidated editor intact', async t => {
  const { raw, document, file } = await fixture(t);
  const offset = source.indexOf('self.act(') + 'self.'.length;
  await fs.writeFile(file, source.replace('name="act"', 'name="elsewhere"'));
  assert.equal(await raw.provideDefinition(document, offset), undefined);
  await fs.writeFile(file, source);
  const pending = raw.provideDefinition(document, offset);
  document.version++;
  assert.equal(await pending, undefined);
  assert.equal(await raw.provideDefinition(document, offset, { isCancellationRequested: true }), undefined);
});

test('unqualified local calls resolve only when the lexical scope does not conflict', async t => {
  const text = source.replace('  self.act();', '  act();');
  const { raw, document } = await fixture(t, text);
  const selection = await raw.provideDefinition(document, text.indexOf('  act();') + 2);
  assert.equal(selection.range.start, text.lastIndexOf('name="act"') + 'name="'.length);
  for (const [before, after] of [['start();', 'start(act: Integer);'],
    ['start();', 'start();\nvars\n  item, act : Integer;']]) {
    const shadowed = text.replace(before, after);
    const other = await fixture(t, shadowed);
    assert.equal(await other.raw.provideDefinition(other.document, shadowed.indexOf('  act();') + 2), undefined);
  }
});

test('inherited definition follows the saved schema and class chain in the normal and inline editors', async t => {
  const text = source.replace('<Class name="Widget">', '<Class name="Widget"><superclass name="Base"/>')
    .replace('  self.inherited();', '  self.inherited();\n  inherited();\n  self.hidden();');
  const { raw, document, navigation, project, opened, vscode } = await fixture(t, text);
  const directory = path.join(project.provider.root, 'schemas');
  const save = async (relative, body) => {
    const filename = path.join(directory, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, body);
    return filename;
  };
  await save('ExactSchema.jox', '<Schema name="ExactSchema"><superschema name="ParentSchema"/></Schema>');
  await save('Elsewhere/types/Base.jox', '<Class name="Base"><JadeMethod name="inherited"/></Class>');
  const base = await save('ParentSchema/types/Base.jox', '<Class name="Base"><superclass name="ParentSchema::Original"/></Class>');
  const filename = await save('ParentSchema/types/Original.jox', '<Class name="Original">\r\n' +
    '  <JadeMethod name="inherited"/>\r\n  <JadeMethod name="hidden"><subAccess>hidden</subAccess></JadeMethod>\r\n</Class>');
  const expected = { start: { line: 1, character: 20 }, end: { line: 1, character: 29 } };
  for (const call of ['self.inherited();', '  inherited();']) {
    const position = text.indexOf(call) + call.indexOf('inherited');
    const location = await raw.provideDefinition(document, position);
    assert.equal(location.uri.fsPath, filename);
    assert.deepEqual({ ...location.range }, expected);
    await navigation.navigateSavedMethod('definition', { document, position, project, isCurrent: () => true });
    assert.deepEqual(opened.at(-1).document.uri, location.uri);
    assert.deepEqual(opened.at(-1).options, { selection: location.range, viewColumn: -2 });
  }
  assert.equal(await raw.provideDefinition(document, text.indexOf('self.hidden()') + 'self.'.length), undefined);
  vscode.workspace.textDocuments.push({ uri: vscode.Uri.file(filename), isDirty: true });
  assert.equal(await raw.provideDefinition(document, text.indexOf('self.inherited()') + 'self.'.length), undefined);
  await fs.writeFile(base, '<Class name="Base"><superclass name="ParentSchema::Original"/><JadeMethod name="inherited"/></Class>');
  await fs.writeFile(filename, 'unreadable farther ancestor');
  const override = await raw.provideDefinition(document, text.indexOf('self.inherited()') + 'self.'.length);
  assert.equal(override.uri.fsPath, base, 'Definition stops at the nearest declaration');
});

test('a typed parameter or simple local resolves to the visible interface declaration', async t => {
  const text = source.replace('start();', 'start(task: IJob input; count: Integer);')
    .replace('begin', 'vars\n  assigned, alternate: IJob;\nbegin')
    .replace('  self.act();', '  task.execute();\n  alternate.execute();\n  other.task.execute();');
  const { raw, document, navigation, project, opened } = await fixture(t, text);
  const directory = path.join(project.provider.root, 'schemas');
  async function save(relative, content) {
    const file = path.join(directory, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return file;
  }
  await save('ExactSchema.jox', '<Schema name="ExactSchema"><superschema name="Contracts"/></Schema>');
  const intf = '<JadeInterface name="IJob">\r\n  <JadeInterfaceMethod name="execute"/>\r\n</JadeInterface>';
  const expected = await save('Contracts/types/IJob.jox', intf);
  await save('Unrelated/types/IJob.jox', intf);
  await save('ExactSchema/types/Concrete.jox', '<Class name="Concrete"><JadeMethod name="execute"/></Class>');
  for (const call of ['task.execute()', 'alternate.execute()']) {
    const position = text.indexOf(call) + call.indexOf('execute');
    const target = await raw.provideDefinition(document, position);
    assert.equal(target.uri.fsPath, expected);
    assert.deepEqual({ ...target.range }, { start: { line: 1, character: 29 }, end: { line: 1, character: 36 } });
    await navigation.navigateSavedMethod('definition', { document, position, project, isCurrent: () => true });
    assert.equal(opened.at(-1).document.uri.fsPath, expected);
  }
  assert.equal(await raw.provideDefinition(document, text.indexOf('other.task.execute()') + 'other.task.'.length), undefined);
  const local = await save('ExactSchema/types/IJob.jox', '<Class name="IJob"><JadeMethod name="execute"/></Class>');
  assert.equal(await raw.provideDefinition(document, text.indexOf('task.execute()') + 'task.'.length), undefined);
  await fs.writeFile(local, intf);
  assert.equal((await raw.provideDefinition(document, text.indexOf('task.execute()') + 'task.'.length)).uri.fsPath, local);
});

test('interface inference refuses conflicting receiver declarations and unqualified package syntax', async t => {
  for (const [declaration, locals] of [
    ['task: IJob', 'vars\n  task: IJob;\n'],
    ['task: Billing::IJob', ''],
    ['task: IJob[2]', '']
  ]) {
    const text = source.replace('start();', 'start(' + declaration + ');')
      .replace('begin', locals + 'begin').replace('  self.act();', '  task.execute();');
    const { raw, document, file } = await fixture(t, text);
    await fs.writeFile(path.join(path.dirname(file), 'IJob.jox'),
      '<JadeInterface name="IJob"><JadeInterfaceMethod name="execute"/></JadeInterface>');
    assert.equal(await raw.provideDefinition(document, text.indexOf('task.execute()') + 'task.'.length), undefined);
  }
});
