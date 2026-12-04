'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { profileResult, registerTestProfileView } = require('../../extension/src/test-profile');

const identity = { schema: 'OrderTestSchema', class: 'OrderTest', method: 'testTotal' };
const method = { schema: 'OrderSchema', class: 'Invoice', method: 'calculateTotal', calls: 2,
  selfElapsedMilliseconds: 6, totalElapsedMilliseconds: 48 };
const completed = { passed: true, code: 0, report: { tests_completed: true, cleanup_complete: true,
  results: [{ ...identity, status: 'passed' }], testProfile: { status: 'complete', version: 1, durationUnit: 'milliseconds',
    processId: 15, methodCount: 1, truncated: false, rows: [method] } } };

test('profile presentation distinguishes cancellation, unsupported capture, empty and truncated results', () => {
  assert.deepEqual(profileResult(identity, { ...completed, cancelled: true }), { status: 'Profiling cancelled', rows: [] });
  assert.deepEqual(profileResult(identity, { ...completed, timedOut: true }).rows, []);
  const withProfile = testProfile => profileResult(identity, { ...completed, report: { ...completed.report, testProfile } });
  assert.equal(withProfile({ status: 'unavailable', error: 'Native profile was absent' }).test, 'Test passed');
  assert.equal(withProfile({ status: 'unsupported' }).status, 'Profiling unavailable');
  assert.equal(withProfile({ ...completed.report.testProfile, methodCount: 0, rows: [] }).status, 'No methods captured');
  const partial = withProfile({ ...completed.report.testProfile, methodCount: 2, truncated: true });
  assert.equal(partial.status, 'Partial profile');
  assert.deepEqual(partial.rows, [method]);
  assert.equal(profileResult(identity, { ...completed, report: { ...completed.report, cleanup_complete: false } }).rows.length, 0);
});

test('profile panel passes only a current rendered row to Class Workspace navigation', async () => {
  let receive, disposed;
  const opened = [];
  const project = {};
  const panel = { webview: { onDidReceiveMessage: listener => { receive = listener; return { dispose() {} }; } },
    reveal() {}, onDidDispose: listener => { disposed = listener; }, dispose: () => disposed() };
  const context = { subscriptions: [] };
  const view = registerTestProfileView({ ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => panel } }, context,
    (...args) => opened.push(args));
  view.show(project, identity, completed);
  const id = /renderId: '([^']+)'/u.exec(panel.webview.html)[1];
  assert.match(panel.webview.html, /Inclusive elapsed \(ms\)/u);
  for (const [column, label, copy] of [[2, 'Self', /excluding time in methods it calls/u],
    [3, 'Inclusive', /including time in methods it calls/u]]) {
    const header = new RegExp('data-column="' + column + '">' + label + ' elapsed \\(ms\\)</button>\\s*' +
      '<button[^>]+popovertarget="timing-help-' + column + '"[^>]+aria-label="About ' + label.toLowerCase() + ' elapsed time"', 'u');
    assert.match(panel.webview.html, header);
    assert.match(panel.webview.html, copy);
  }
  assert.match(panel.webview.html, /target\.closest\('button\[data-index\],button\[data-column\]'\)/u);
  assert.match(panel.webview.html, /th\[aria-sort="descending"\] > button\[data-column\]::after/u);
  await receive({ command: 'openMethod', index: 1, renderId: id });
  await receive({ command: 'openMethod', index: 0, renderId: id });
  assert.deepEqual(opened, [[project, method]]);
  view.show(project, identity, { code: 130, cancelled: true });
  await receive({ command: 'openMethod', index: 0, renderId: id });
  assert.equal(opened.length, 1);
  assert.match(panel.webview.html, /Profiling cancelled/u);
  assert.doesNotMatch(panel.webview.html, /calculateTotal/u);
  context.subscriptions[0].dispose();
});
