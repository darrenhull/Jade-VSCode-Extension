'use strict';

const { randomUUID } = require('node:crypto');

const maxRows = 1000;
const durationFields = ['selfElapsedMilliseconds', 'totalElapsedMilliseconds'];
const cleanName = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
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
  const rows = profile.rows.filter(row => row && [row.schema, row.class, row.method].every(cleanName) &&
    ['calls', ...durationFields].every(field => nonnegativeInteger(row[field])));
  const partial = profile.status === 'partial' || profile.truncated || profile.methodCount !== rows.length;
  return { status: partial ? 'Partial profile' : rows.length ? 'Profile complete' : 'No methods captured',
    test, message, rows, methodCount: profile.methodCount, processId: profile.processId };
}

function profileHtml(identity, result, renderId) {
  const nonce = randomUUID();
  const format = new Intl.NumberFormat();
  const rows = result.rows.map((row, index) => ({ row, index })).sort((a, b) =>
    b.row.selfElapsedMilliseconds - a.row.selfElapsedMilliseconds || qualified(a.row).localeCompare(qualified(b.row)));
  const headers = [{ label: 'Method' }, { label: 'Calls' },
    { label: 'Self elapsed (ms)', help: 'About self elapsed time',
      detail: 'Total elapsed time spent inside this method across all its calls, excluding time in methods it calls.' },
    { label: 'Inclusive elapsed (ms)', help: 'About inclusive elapsed time',
      detail: 'Total elapsed time across all calls to this method, including time in methods it calls.' }];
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
${rows.length ? `<div class="table"><table aria-label="Profiled methods"><thead><tr>${headers.map(({ label, help }, index) =>
    '<th scope="col" aria-sort="' + (index === 2 ? 'descending' : 'none') + '"><button type="button" data-column="' + index + '">' + label + '</button>' +
    (help ? '<button type="button" class="timing-help" popovertarget="timing-help-' + index + '" aria-label="' + help + '" aria-describedby="timing-help-' + index + '">?</button>' : '') + '</th>').join('')}</tr></thead>
<tbody>${rows.map(({ row, index }) => `<tr><td><button type="button" data-index="${index}">${escape(qualified(row))}</button></td>${['calls', ...durationFields].map(field =>
    '<td data-value="' + row[field] + '">' + format.format(row[field]) + '</td>').join('')}</tr>`).join('')}</tbody></table></div>
${headers.map(({ detail }, index) => detail ? '<p id="timing-help-' + index + '" class="timing-tip" popover>' + detail + '</p>' : '').join('')}` : ''}
</main><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const table = document.querySelector('table');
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
table?.addEventListener('click', ({ target }) => {
  const button = target.closest('button[data-index],button[data-column]');
  if (!button) return;
  if (button.dataset.index !== undefined) {
    vscode.postMessage({ command: 'openMethod', index: Number(button.dataset.index), renderId: '${renderId}' });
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
  let panel, current;
  context.subscriptions.push({ dispose: () => panel?.dispose() });
  return { show(project, identity, result) {
    const title = 'Profile · ' + identity.method;
    const profile = profileResult(identity, result), renderId = randomUUID();
    current = { project, profile, renderId };
    if (!panel) {
      panel = vscode.window.createWebviewPanel('jade.testProfile', title, vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [] });
      const messages = panel.webview.onDidReceiveMessage(async message => {
        if (message?.command !== 'openMethod' || message.renderId !== current?.renderId || !Number.isSafeInteger(message.index)) return;
        const row = current.profile.rows[message.index];
        if (!row) return;
        try { await openMethod?.(current.project, row); }
        catch (error) { void vscode.window.showInformationMessage(error.message || 'This method is unavailable in the saved JOX class.'); }
      });
      panel.onDidDispose(() => { messages.dispose(); panel = undefined; current = undefined; });
    } else {
      panel.title = title;
      panel.reveal();
    }
    panel.webview.html = profileHtml(identity, profile, renderId);
    return panel;
  } };
}

module.exports = { registerTestProfileView, profileResult };
