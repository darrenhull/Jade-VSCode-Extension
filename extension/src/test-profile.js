'use strict';

const { randomUUID } = require('node:crypto');
const { cleanRow, fields, keyOf, targetKey, revision, baselineKey, saveable, readBaseline, saveBaseline, compareProfiles } = require('./test-profile-comparison');

const maxRows = 1000;

const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const qualified = ({ schema, class: owner, method }) => [schema, owner, method].join('::');
const escape = value => String(value).replace(/[&<>"']/gu, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

function profileResult(identity, result) {
  const report = result?.report;
  const profile = report?.testProfile;
  const outcome = report?.results?.find?.(row => row?.schema === identity.schema && row.class === identity.class && row.method === identity.method);
  const test = outcome?.status === 'passed' ? 'Test passed' : outcome?.status === 'failed' ? 'Test failed' :
    outcome?.status === 'skipped' ? 'Test skipped' : undefined;
  if (result?.cancelled || result?.code === 130) return { status: 'Profiling cancelled', rows: [] };
  const message = [profile?.message, profile?.error, outcome?.message, report?.error].find(value => typeof value === 'string' && value.trim())?.slice(0, 4096);
  if (result?.timedOut) return { status: 'Profiling timed out', test, message, rows: [] };
  if (report?.reason === 'savedCheckoutNotApplied') return { status: 'Working needs the saved checkout',
    message: 'Use Apply Working Changes in Jade Tools to review the saved changes, then profile the test again.', rows: [] };
  if (['unsupported', 'unavailable'].includes(profile?.status)) return { status: 'Profiling unavailable', test, message, rows: [] };
  if (profile?.status !== 'complete' && profile?.status !== 'partial')
    return { status: 'No profile captured', test, message, rows: [] };
  if (report.tests_completed !== true || report.cleanup_complete !== true)
    return { status: 'No verified profile captured', test, message, rows: [] };
  if (profile.version !== 1 || profile.durationUnit !== 'milliseconds' || !nonnegativeInteger(profile.processId) || !profile.processId ||
      !Array.isArray(profile.rows) || profile.rows.length > maxRows || !nonnegativeInteger(profile.methodCount) ||
      profile.methodCount < profile.rows.length || typeof profile.truncated !== 'boolean')
    return { status: 'The Jade CLI returned an invalid profile', test, rows: [] };
  const seen = new Set();
  const rows = profile.rows.map(cleanRow).filter(row => {
    if (!row || seen.has(keyOf(row))) return false;
    seen.add(keyOf(row));
    return true;
  });
  const partial = profile.status === 'partial' || profile.truncated || profile.methodCount !== rows.length;
  return { status: partial ? 'Partial profile' : rows.length ? 'Profile complete' : 'No methods captured',
    test, message, rows, methodCount: profile.methodCount, processId: profile.processId,
    successful: result.code === 0 && test === 'Test passed', target: targetKey(report.workingIdentity), revision: revision(report.workingCommit) };
}

function profileHtml(identity, result, renderId, { canSave, baseline, comparison } = {}) {
  const nonce = randomUUID();
  const format = new Intl.NumberFormat();
  const rows = result.rows.map((row, index) => ({ row, index })).sort((a, b) =>
    b.row.selfElapsedMilliseconds - a.row.selfElapsedMilliseconds || qualified(a.row).localeCompare(qualified(b.row)));
  const headers = [{ label: 'Method' }, { label: 'Calls' },
    { label: 'Self elapsed (ms)', help: 'About self elapsed time',
      detail: 'Total elapsed time spent inside this method across all its calls, excluding time in methods it calls.' },
    { label: 'Inclusive elapsed (ms)', help: 'About inclusive elapsed time',
      detail: 'Total elapsed time across all calls to this method, including time in methods it calls.' }];
  const signed = new Intl.NumberFormat(undefined, { signDisplay: 'exceptZero' });
  const baselineDate = baseline?.capturedAt ? new Date(baseline.capturedAt).toLocaleString() : undefined;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Jade Test Profile</title>
<style nonce="${nonce}">
 body { font:var(--vscode-font-size) var(--vscode-font-family); color:var(--vscode-foreground); padding:24px; margin:0; }
 h1 { font-size:1.65em; margin:0 0 .4em; } p { margin:.4em 0; overflow-wrap:anywhere; }
 #test { color:var(--vscode-descriptionForeground); } .summary { margin:1.3em 0; } .table { overflow:auto; }
 table { border-collapse:collapse; width:100%; } td,th { border-bottom:1px solid var(--vscode-panel-border); padding:.55em .7em; }
 th { text-align:left; background:var(--vscode-sideBar-background); white-space:nowrap; }
 td:not(:first-child),th:not(:first-child) { text-align:right; font-variant-numeric:tabular-nums; }
 button { color:inherit; font:inherit; background:none; padding:0; border:0; cursor:pointer; }
 button:focus-visible { outline:1px solid var(--vscode-focusBorder); outline-offset:3px; }
 td button { text-align:left; overflow-wrap:anywhere; color:var(--vscode-textLink-foreground); }
 td button:hover { text-decoration:underline; }
 th[aria-sort="ascending"] > button[data-column]::after { content:" ▲"; }
 th[aria-sort="descending"] > button[data-column]::after { content:" ▼"; }
 .actions { display:flex; flex-wrap:wrap; gap:.65em; align-items:center; margin:1em 0; }
 .actions button { padding:.35em .75em; border:1px solid var(--vscode-panel-border); border-radius:3px; }
 .actions button[aria-pressed="true"], .actions button[data-action] { background:var(--vscode-button-background); color:var(--vscode-button-foreground); }
 .actions button:disabled { opacity:.6; cursor:default; }
 .warning { color:var(--vscode-editorWarning-foreground); } td small { display:block; color:var(--vscode-descriptionForeground); }
 .timing-help { display:inline-grid; place-items:center; border:1px solid var(--vscode-descriptionForeground);
   border-radius:50%; width:1.2em; height:1.2em; margin-inline-start:.5em; font-size:.9em; color:var(--vscode-descriptionForeground); }
 .timing-help:hover,.timing-help:focus-visible { color:var(--vscode-textLink-foreground); border-color:currentColor; }
 .timing-tip { position:fixed; inset:0 auto auto 0; margin:0; box-sizing:border-box; width:min(18rem,calc(100vw - 16px));
   padding:.65em .85em; font:inherit; line-height:1.45; color:var(--vscode-editorHoverWidget-foreground,var(--vscode-foreground));
   background:var(--vscode-editorHoverWidget-background); border:1px solid var(--vscode-editorHoverWidget-border);
   border-radius:4px; box-shadow:0 2px 8px var(--vscode-widget-shadow); }
</style></head>
<body><main><header><h1>Jade Test Profile</h1><p id="test">${escape(qualified(identity))}</p></header>
<section class="summary" aria-label="Result"><p><strong>${escape(result.status)}</strong>${result.test ? ' · ' + escape(result.test) : ''}</p>
${result.processId ? '<p>' + format.format(result.rows.length) + ' of ' + format.format(result.methodCount) + ' methods · Process ' + format.format(result.processId) + '</p>' : ''}
${result.message ? '<p>' + escape(result.message) + '</p>' : ''}</section>
${canSave || comparison ? `<div class="actions">${comparison ? '<button type="button" data-view="current" aria-pressed="true">Current</button><button type="button" data-view="compare" aria-pressed="false">Compare</button>' : ''}${canSave ? '<button type="button" data-action="saveBaseline">' + (baseline ? 'Replace Baseline' : 'Set as Baseline') + '</button>' : ''}</div>` : ''}
${baselineDate ? '<p>Baseline saved ' + escape(baselineDate) + '</p>' : ''}
<section id="current-profile" aria-label="Current profile">
${rows.length ? `<div class="table"><table aria-label="Profiled methods"><thead><tr>${headers.map(({ label, help }, index) =>
    '<th scope="col" aria-sort="' + (index === 2 ? 'descending' : 'none') + '"><button type="button" data-column="' + index + '">' + label + '</button>' +
    (help ? '<button type="button" class="timing-help" popovertarget="timing-help-' + index + '" aria-label="' + help + '" aria-describedby="timing-help-' + index + '">?</button>' : '') + '</th>').join('')}</tr></thead>
<tbody>${rows.map(({ row, index }) => `<tr><td><button type="button" data-index="${index}">${escape(qualified(row))}</button></td>${fields.map(field =>
    '<td data-value="' + row[field] + '">' + format.format(row[field]) + '</td>').join('')}</tr>`).join('')}</tbody></table></div>
${headers.map(({ detail }, index) => detail ? '<p id="timing-help-' + index + '" class="timing-tip" popover>' + detail + '</p>' : '').join('')}` : ''}
</section>
${comparison ? `<section id="compare-profile" aria-label="Compare profiles" hidden>
<p>${comparison.verifiedTarget ? 'Same verified Working target. ' : ''}Positive changes mean more calls or elapsed time. Timings can vary between runs.</p>
${baseline?.revision && result.revision ? `<p>Working revision: ${escape(baseline.revision.slice(0, 12))} → ${escape(result.revision.slice(0, 12))}</p>` : ''}
${comparison.notices.map(notice => '<p class="warning">' + escape(notice) + '</p>').join('')}
<div class="table"><table aria-label="Method changes"><thead><tr>${['Method', 'Call change', 'Self time change (ms)', 'Inclusive time change (ms)'].map((label, index) => `<th scope="col" aria-sort="${index === 2 ? 'descending' : 'none'}"><button type="button" data-column="${index}">${label}</button></th>`).join('')}</tr></thead>
<tbody>${comparison.rows.map(({ row, before, after, deltas }, index) => `<tr><td><button type="button" data-index="${index}">${escape(qualified(row))}</button>${before && after ? '' : '<small>' + (after ? 'New in capture' : 'Not in current capture') + '</small>'}</td>${fields.map(field => `<td data-value="${deltas[field]}">${signed.format(deltas[field])}<small>${format.format(before?.[field] ?? 0)} → ${format.format(after?.[field] ?? 0)}</small></td>`).join('')}</tr>`).join('')}</tbody></table></div></section>` : ''}
</main><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const renderId = '${renderId}';
const viewButtons = document.querySelectorAll('button[data-view]');
for (const button of viewButtons) button.addEventListener('click', () => {
  for (const option of viewButtons) option.setAttribute('aria-pressed', String(option === button));
  for (const view of ['current', 'compare']) document.getElementById(view + '-profile').hidden = button.dataset.view !== view;
});
const baselineButton = document.querySelector('button[data-action="saveBaseline"]');
baselineButton?.addEventListener('click', () => {
  baselineButton.disabled = true;
  vscode.postMessage({ command: 'saveBaseline', renderId });
});
window.addEventListener('message', ({ data }) => {
  if (data?.command === 'baselineSaveFailed' && data.renderId === renderId && baselineButton) baselineButton.disabled = false;
});
for (const button of document.querySelectorAll('.timing-help')) {
  const tip = button.popoverTargetElement;
  tip?.addEventListener('toggle', ({ newState }) => {
    if (newState !== 'open') return;
    const anchor = button.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect(), gap = 8;
    tip.style.left = Math.max(gap, Math.min(anchor.right - width, innerWidth - width - gap)) + 'px';
    tip.style.top = Math.max(gap, anchor.bottom + height + gap <= innerHeight ? anchor.bottom + gap : anchor.top - height - gap) + 'px';
  });
}
for (const table of document.querySelectorAll('table')) table.addEventListener('click', ({ target }) => {
  const button = target.closest('button[data-index],button[data-column]');
  if (!button) return;
  if (button.dataset.index !== undefined) {
    vscode.postMessage({ command: 'openMethod', index: Number(button.dataset.index),
      view: table.closest('#compare-profile') ? 'compare' : 'current', renderId: '${renderId}' });
    return;
  }
  const column = Number(button.dataset.column), head = button.parentElement;
  const previous = head.getAttribute('aria-sort');
  const direction = previous === 'descending' || previous === 'none' && column === 0 ? 'ascending' : 'descending';
  const sign = direction === 'ascending' ? 1 : -1;
  for (const header of table.tHead.rows[0].cells) header.setAttribute('aria-sort', header === head ? direction : 'none');
  const body = table.tBodies[0];
  const rows = [...body.rows].sort((a, b) => sign * (column === 0
    ? a.cells[0].textContent.localeCompare(b.cells[0].textContent)
    : Number(a.cells[column].dataset.value) - Number(b.cells[column].dataset.value)));
  body.append(...rows);
});
</script></body></html>`;
}

function registerTestProfileView(vscode, context, openMethod) {
  let panel, current, saving;
  const state = context.workspaceState;
  function render() {
    const { identity, profile, key, renderId } = current;
    const baseline = readBaseline(state, key);
    current.comparison = compareProfiles(baseline, profile);
    panel.webview.html = profileHtml(identity, profile, renderId, {
      canSave: !!state && !!key && saveable(profile), baseline, comparison: current.comparison
    });
  }
  context.subscriptions.push({ dispose: () => panel?.dispose() });
  return { show(project, identity, result) {
    const title = 'Profile · ' + identity.method;
    const profile = profileResult(identity, result), renderId = randomUUID();
    current = { project, identity, profile, renderId, key: baselineKey(project, identity) };
    if (!panel) {
      panel = vscode.window.createWebviewPanel('jade.testProfile', title, vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [] });
      const messages = panel.webview.onDidReceiveMessage(async message => {
        if (!current || message?.renderId !== current.renderId) return;
        if (message.command === 'saveBaseline') {
          const capture = current;
          if (saving || !state || !capture.key || !saveable(capture.profile)) {
            void panel?.webview.postMessage?.({ command: 'baselineSaveFailed', renderId: capture.renderId });
            return;
          }
          saving = true;
          try {
            await saveBaseline(state, capture.key, capture.profile);
            if (current?.key === capture.key) { current.renderId = randomUUID(); render(); }
          } catch {
            void vscode.window.showErrorMessage?.('Could not save the Jade test profile baseline.');
            if (current === capture) void panel?.webview.postMessage?.({ command: 'baselineSaveFailed', renderId: capture.renderId });
          } finally { saving = false; }
          return;
        }
        if (message.command !== 'openMethod' || !Number.isSafeInteger(message.index)) return;
        const row = message.view === 'compare' ? current.comparison?.rows[message.index]?.row : current.profile.rows[message.index];
        if (!row) return;
        try { await openMethod?.(current.project, row); }
        catch (error) { void vscode.window.showInformationMessage(error.message || 'This method is unavailable in the saved JOX class.'); }
      });
      panel.onDidDispose(() => { messages.dispose(); panel = undefined; current = undefined; });
    } else {
      panel.title = title;
      panel.reveal();
    }
    render();
    return panel;
  } };
}

module.exports = { registerTestProfileView, profileResult };
