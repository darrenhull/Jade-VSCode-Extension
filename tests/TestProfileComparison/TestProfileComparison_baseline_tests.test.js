'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerTestProfileView } = require('../../extension/src/test-profile');

const identity = { schema: 'Tests', class: 'OrderTest', method: 'testOrder' };
const row = (schema, name, ms) => ({ schema, class: 'Order', method: name, calls: 2,
  selfElapsedMilliseconds: ms, totalElapsedMilliseconds: ms + 2 });
function capture(rows, { partial = false, target } = {}) {
  return { code: 0, report: { tests_completed: true, cleanup_complete: true, workingIdentity: target,
    results: [{ ...identity, status: 'passed' }], testProfile: { status: partial ? 'partial' : 'complete',
      version: 1, durationUnit: 'milliseconds', processId: 12, methodCount: rows.length, truncated: partial, rows } } };
}
function fixture(values = new Map()) {
  let receive;
  const opened = [], notices = [], project = { folder: { uri: { toString: () => 'file:///jade-worktree' } } };
  const panel = { webview: { onDidReceiveMessage: listener => { receive = listener; return { dispose() {} }; } },
    onDidDispose() {}, reveal() {} };
  const context = { subscriptions: [], workspaceState: { get: key => values.get(key),
    async update(key, value) { values.set(key, value); } } };
  const vscode = { ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => panel,
    showErrorMessage: message => notices.push(message) } };
  const view = registerTestProfileView(vscode, context, (...args) => opened.push(args));
  const send = (command, extra = {}) => receive({ command, renderId: /renderId: '([^']+)'/u.exec(panel.webview.html)[1], ...extra });
  return { view, project, panel, send, opened, values };
}

test('save a complete baseline and compare the same test after reopening the panel', async () => {
  const a = fixture();
  a.view.show(a.project, identity, capture([row('Sales', 'calculate', 7), row('Legacy', 'calculate', 12)], { target: 'target-a' }));
  assert.match(a.panel.webview.html, /Set as Baseline/u);
  await a.send('saveBaseline');
  assert.equal(a.values.size, 1);
  const b = fixture(a.values);
  b.view.show(b.project, identity, capture([row('Sales', 'calculate', 30), row('New', 'validate', 1)], { target: 'target-a' }));
  assert.match(b.panel.webview.html, /Compare/u);
  assert.match(b.panel.webview.html, /Same verified Working target/u);
  assert.match(b.panel.webview.html, /data-value="23">\+23/u);
  assert.match(b.panel.webview.html, /Legacy::Order::calculate/u);
  await b.send('openMethod', { index: 0, view: 'compare' });
  assert.equal(b.opened[0][1].schema, 'Sales');
  b.view.show(b.project, { ...identity, schema: 'OtherTests' }, capture([row('Sales', 'calculate', 30)]));
  assert.doesNotMatch(b.panel.webview.html, /aria-label="Compare profiles"/u);
});

test('partial, cancelled and unverified runs never imply a complete like-for-like result', async () => {
  const a = fixture();
  a.view.show(a.project, identity, capture([row('Sales', 'calculate', 7), row('Legacy', 'calculate', 12)], { target: 'target-a' }));
  await a.send('saveBaseline');
  const original = [...a.values];
  a.view.show(a.project, identity, capture([row('Sales', 'calculate', 9)], { partial: true }));
  assert.match(a.panel.webview.html, /Partial capture/u);
  assert.match(a.panel.webview.html, /Working target could not be verified/u);
  assert.doesNotMatch(a.panel.webview.html, /Legacy::Order::calculate/u);
  await a.send('saveBaseline');
  assert.deepEqual([...a.values], original);
  a.view.show(a.project, identity, { cancelled: true, code: 130 });
  await a.send('saveBaseline');
  assert.deepEqual([...a.values], original);
  a.view.show(a.project, identity, capture([row('Sales', 'calculate', 9)], { target: 'target-b' }));
  assert.match(a.panel.webview.html, /Working targets differ/u);
});


test('stale webview commands cannot save or navigate a newer capture', async () => {
  const a = fixture();
  a.view.show(a.project, identity, capture([row('Sales', 'before', 4)]));
  const oldRender = /renderId: '([^']+)'/u.exec(a.panel.webview.html)[1];
  a.view.show(a.project, identity, capture([row('Sales', 'after', 7)]));
  await a.send('saveBaseline', { renderId: oldRender });
  await a.send('openMethod', { renderId: oldRender, index: 0 });
  assert.equal(a.values.size, 0);
  assert.deepEqual(a.opened, []);
  await a.send('saveBaseline');
  a.view.show({ folder: { uri: { toString: () => 'file:///other-worktree' } } }, identity,
    capture([row('Sales', 'after', 7)]));
  assert.doesNotMatch(a.panel.webview.html, /aria-label="Compare profiles"/u);
});

test('duplicate methods and a failed test cannot replace a complete baseline', async () => {
  const a = fixture();
  const first = row('Sales', 'calculate', 7);
  a.view.show(a.project, identity, capture([first]));
  await a.send('saveBaseline');
  const original = [...a.values];
  a.view.show(a.project, identity, capture([first, { ...first, calls: 42 }]));
  assert.match(a.panel.webview.html, /Partial profile/u);
  await a.send('saveBaseline');
  const failed = capture([first]);
  failed.code = 1;
  failed.report.results[0].status = 'failed';
  a.view.show(a.project, identity, failed);
  assert.match(a.panel.webview.html, /did not pass/u);
  await a.send('saveBaseline');
  a.view.show(a.project, identity, { ...capture([first]), code: 2 });
  await a.send('saveBaseline');
  assert.deepEqual([...a.values], original);
});
