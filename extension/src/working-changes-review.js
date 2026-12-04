'use strict';

const hiddenCharacters = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !hiddenCharacters.test(value);
const displayPath = value => typeof value === 'string' && value.length <= 240 && !hiddenCharacters.test(value) &&
  !/[\\:]/u.test(value) && (value === '.jadegit' || value.startsWith('schemas/')) &&
  value.split('/').every(part => part && part !== '.' && part !== '..');

function workingChangesProposal(result) {
  const report = result?.report;
  if (result?.passed !== false || result.cancelled || result.timedOut || report?.reason !== 'savedCheckoutNotApplied' ||
      report.executionAttempted !== false || report.canApplyWorkingChanges !== true ||
      !identity(report.workingIdentity) || !identity(report.savedCheckoutIdentity)) return;
  const paths = report.blockingPaths, count = report.blockingPathCount, omitted = report.omittedBlockingPathCount;
  if (!Array.isArray(paths) || paths.length > 8 || !paths.every(displayPath) || !Number.isSafeInteger(count) ||
      count < 0 || !Number.isSafeInteger(omitted) || omitted < 0 || count !== paths.length + omitted ||
      count > 0 && paths.length === 0) return;
  return { paths, count, omitted, workingIdentity: report.workingIdentity, savedCheckoutIdentity: report.savedCheckoutIdentity };
}

async function confirmWorkingChanges(vscode, proposal, { run = true } = {}) {
  const { paths, omitted, count } = proposal;
  const action = run ? 'Apply Working Changes & Run' : 'Apply Working Changes';
  const revisionOnly = count === 0;
  const title = revisionOnly ? 'Working is behind the saved checkout revision.' : 'Saved Jade changes are waiting to be applied to Working.';
  const operation = revisionOnly ? 'Synchronize the checkout revision in Working' : 'Apply the saved changes to the configured Working database';
  const changes = revisionOnly ? ['No saved Jade files differ.'] : [
    count + (count === 1 ? ' changed path' : ' changed paths'), ...paths,
    ...(omitted ? [omitted + (omitted === 1 ? ' additional path omitted' : ' additional paths omitted')] : [])
  ];
  const detail = [operation + (run ? ', then run the original selection.' : '.'), ...changes].join('\n');
  return await vscode.window.showWarningMessage(title, { modal: true, detail }, action) === action;
}

async function withApprovedWorkingChanges(result, { token, review, validate, retry }) {
  const proposal = review && workingChangesProposal(result);
  if (!proposal) return result;
  const cancelled = () => ({ code: 130, passed: false, cancelled: true, report: { executionAttempted: false,
    error: 'Working changes review was cancelled.' } });
  if (token?.isCancellationRequested) return cancelled();
  let subscription;
  const cancellation = new Promise(resolve => { subscription = token?.onCancellationRequested?.(() => resolve(false)); });
  try {
    if (token?.isCancellationRequested) return cancelled();
    const approved = await Promise.race([cancellation, review(proposal)]);
    if (token?.isCancellationRequested) return cancelled();
    if (approved !== true) return result;
    validate?.();
  } catch (error) {
    if (token?.isCancellationRequested) return cancelled();
    return { ...result, report: { ...result.report, error: error.message } };
  } finally { subscription?.dispose(); }
  return retry({ applySavedWorkingChanges: true, expectedWorkingIdentity: proposal.workingIdentity,
    expectedSavedCheckoutIdentity: proposal.savedCheckoutIdentity });
}

module.exports = { confirmWorkingChanges, withApprovedWorkingChanges, workingChangesProposal, displayPath };
