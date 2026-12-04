'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { workingChangesStatus, registerWorkingChangesView } = require('../../extension/src/working-changes-view');

const workingCommit = 'a'.repeat(40);
const checkoutCommit = 'b'.repeat(40);
const path = 'schemas/Demo/types/Fish.jox';
const refusal = { passed: false, report: {
  reason: 'savedCheckoutNotApplied', executionAttempted: false, canApplyWorkingChanges: true,
  workingIdentity: 'working', savedCheckoutIdentity: 'saved', blockingPaths: [path],
  blockingPathCount: 1, omittedBlockingPathCount: 0
} };

test('official preview lists reviewed paths but never interprets an opaque consent identity as a revision', () => {
  const status = workingChangesStatus(refusal);
  assert.deepEqual(status.paths, [path]);
  assert.equal(status.canApply, true);
  assert.equal(status.workingCommit, undefined);
  assert.equal(status.diffBaseCommit, undefined);
});

test('expanded native preview paths are checked independently of the bounded consent list', () => {
  const upgraded = { ...refusal, report: { ...refusal.report, workingCommit, checkoutCommit, diffBaseCommit: workingCommit,
    changedPaths: [path, 'schemas/Demo/types/Car.jox'], changedPathCount: 2, omittedChangedPathCount: 0, changedPathsComplete: true } };
  assert.deepEqual(workingChangesStatus(upgraded).paths, upgraded.report.changedPaths);
  assert.equal(workingChangesStatus(upgraded).diffBaseCommit, workingCommit);
  upgraded.report.changedPaths[1] = 'schemas/../private.jox';
  assert.deepEqual(workingChangesStatus(upgraded).paths, [path]);
  upgraded.report.diffBaseCommit = checkoutCommit;
  assert.equal(workingChangesStatus(upgraded).diffBaseCommit, undefined);
});

test('a verified recovery blocks Apply and never implies the saved checkout is current', () => {
  const status = workingChangesStatus({ passed: true, report: { workingCommit: null, checkoutCommit, recoveryState: 'pending', pendingRecovery: { mode: 'linkedDelta', commit: workingCommit } } });
  assert.equal(status.state, 'recovery');
  assert.equal(status.canApply, false);
  assert.equal(status.pendingRecovery.commit, workingCommit);
});

test('the collapsed view makes no request and the visible view uses a passive status only until Check', async () => {
  const calls = [], commands = new Map(), folder = { name: 'Demo', uri: { fsPath: 'C:/Demo', toString: () => 'file:///C:/Demo' } };
  const project = { folder, provider: { workingChangesStatus: async () => { calls.push('status'); return { passed: true, report: { checkoutCommit, recoveryState: 'none' } }; } } };
  let provider;
  const view = { visible: false, onDidChangeVisibility: () => ({ dispose() {} }) };
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 }, ThemeIcon: class {},
    ProgressLocation: { Notification: 15 },
    window: { createTreeView: (_id, options) => { provider = options.treeDataProvider; return view; },
      withProgress: (_options, work) => work({}, {}) },
    workspace: {},
    commands: { registerCommand: (name, command) => { commands.set(name, command); return { dispose() {} }; } }
  };
  registerWorkingChangesView(vscode, { subscriptions: [] }, {
    folders: () => [folder], project: () => project, applyWorkingChanges: async (_project, options) => {
      assert.equal(options.reviewWorkingChanges, undefined);
      calls.push('check'); return refusal;
    }
  });
  provider.getChildren();
  assert.deepEqual(calls, []);
  view.visible = true;
  provider.getChildren();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['status']);
  await commands.get('jadeNative.checkWorkingChanges')();
  assert.deepEqual(calls, ['status', 'check']);
  assert.ok(provider.getChildren().some(row => row.path === path));
});
