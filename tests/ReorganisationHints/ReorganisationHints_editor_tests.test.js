'use strict';
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const test = require('node:test');
const assert = require('node:assert/strict');
const {registerReorganisationHints} = require('../../extension/src/reorganisation-editor-hints');

test('editor registrations compare locally, drop stale results and explain missing Working evidence', async (t) => {
  const uri = fsPath => ({scheme: 'file', fsPath, toString: () => fsPath});
  const folder = {uri: uri(path.resolve('fixture'))};
  const makeClass = type => `<Class name="Ledger"><PrimAttribute name="count"><type name="${type}"/></PrimAttribute></Class>`;
  const file = {uri: uri(path.join(folder.uri.fsPath,'schemas','Test','types','Ledger.jox')),
    getText: () => makeClass('Integer'), positionAt: offset => ({line: 0, character: offset}), isDirty: true, version: 1};
  const initial = {checkoutRoot: folder.uri.fsPath, diffBaseCommit: '1'.repeat(40)};
  let baseline = initial, rows, reads = 0, refresh, change, save, finish;
  const blocked = new Promise(resolve => {finish = resolve;});
  const listen = () => ({dispose(){}});
  const store = {set: (_uri, values) => {rows = values;}, delete: () => {rows = undefined;}, dispose(){}};
  class Range {constructor(...values) {this.values = values;}}
  class Diagnostic {constructor(range,message,severity) {Object.assign(this,{range,message,severity});}}
  const vscode = {Range, Diagnostic, DiagnosticSeverity: {Information: 2},
    languages: {createDiagnosticCollection: () => store},
    extensions: {getExtension: () => ({activate: async () => ({getAPI: () => ({git:{path:'git'}})})})},
    workspace: {getWorkspaceFolder: () => folder, onDidChangeTextDocument(fn) {change = fn; return listen();},
      onDidSaveTextDocument(fn) {save = fn; return listen();}, onDidCloseTextDocument: listen},
    window: {visibleTextEditors: [{document: file}], onDidChangeVisibleTextEditors: listen}};
  const context = {subscriptions: []};
  registerReorganisationHints(vscode, context,
    {baseline: () => baseline, onDidChangeBaseline(fn) {refresh = fn; return listen();}},
    async (_, __, commit, relative) => {
      assert.equal(relative,'schemas/Test/types/Ledger.jox');
      reads++;
      return commit === initial.diffBaseCommit ? blocked : makeClass('String');
    });
  t.after(() => context.subscriptions.reverse().forEach(item => item.dispose()));
  await sleep(30);
  assert.equal(reads, 1);
  baseline = undefined;
  refresh();
  finish(makeClass('Boolean'));
  await sleep(250);
  assert.match(rows[0].message,/impact unknown/);
  assert.match(rows[0].message,/Save or set aside your edits before running Check Saved Changes/);
  baseline = {checkoutRoot: folder.uri.fsPath, diffBaseCommit: '2'.repeat(40)};
  refresh();
  await sleep(250);
  assert.match(rows[0].message,/String to Integer.*May require reorganisation.*222222222222/);
  assert.equal(rows[0].severity, 2);
  file.version++;
  change({document:file});
  await sleep(250);
  assert.equal(reads, 2, 'typing does not fetch the same baseline again');
  file.isDirty = false;
  save(file);
  assert.equal(rows, undefined, 'saving clears the unsaved diagnostic');
});
