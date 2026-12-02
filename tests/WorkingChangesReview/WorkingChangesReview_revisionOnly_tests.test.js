'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { confirmWorkingChanges, withApprovedWorkingChanges } = require('../../extension/src/working-changes-review');

const stale = { passed: false, code: 2, report: {
  reason: 'savedCheckoutNotApplied', executionAttempted: false, canApplyWorkingChanges: true,
  workingIdentity: 'working-id', savedCheckoutIdentity: 'saved-id',
  blockingPaths: [], blockingPathCount: 0, omittedBlockingPathCount: 0
} };

for (const run of [false, true]) test('eligible revision-only review retains explicit approval, run=' + run, async () => {
  const prompts = [], requests = [];
  const vscode = { window: { async showWarningMessage(...args) { prompts.push(args); return args.at(-1); } } };
  const result = await withApprovedWorkingChanges(stale, {
    review: proposal => confirmWorkingChanges(vscode, proposal, { run }),
    retry: request => { requests.push(request); return { passed: true }; }
  });
  assert.equal(result.passed, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0][2], run ? 'Apply Working Changes & Run' : 'Apply Working Changes');
  assert.match(prompts[0][1].detail, /Synchronize the checkout revision/);
  assert.match(prompts[0][1].detail, /No saved Jade files differ\./);
  assert.equal(prompts[0][1].detail.includes('run the original selection'), run);
  assert.deepEqual(requests, [{ applySavedWorkingChanges: true, expectedWorkingIdentity: 'working-id',
    expectedSavedCheckoutIdentity: 'saved-id' }]);
});

test('a nonzero proposal with every changed path omitted still refuses review', async () => {
  const unreviewable = { ...stale, report: { ...stale.report, blockingPathCount: 1, omittedBlockingPathCount: 1 } };
  assert.equal(await withApprovedWorkingChanges(unreviewable, {
    review: () => assert.fail('Unexpected approval prompt for omitted paths'),
    retry: () => assert.fail('Unexpected apply for omitted paths')
  }), unreviewable);
});
