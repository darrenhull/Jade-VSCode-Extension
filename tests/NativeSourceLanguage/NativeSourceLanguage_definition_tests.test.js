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
    window: { setStatusBarMessage: message => { messages.push(message); },
      showTextDocument: async (document, options) => opened.push({ document, options }) }
  };
  const navigation = registerNativeSourceLanguage(vscode, { subscriptions: [] }, {
    projectForUri: () => project,
    ensurePrepared: () => { throw Error('Unexpected whole-project preparation'); }
  });
  const raw = providers.find(({ selector }) => selector.language === 'jade-jox' && selector.scheme === 'file');
  assert.ok(raw, 'Raw .jox must have a Definition provider');
  return { file, raw: raw.provider, document, navigation, messages, opened, project };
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
  await navigation.navigateSavedMethod('references', { document, project, position: source.indexOf('self.act(') });
  assert.match(messages.at(-1), /references.*native/i);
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
