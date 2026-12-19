'use strict';

const path = require('node:path');
const { compareDeclarations, maxSourceLength } = require('./reorganisation-hints');
const { readWorkingRevisionFile } = require('./working-changes-diff');

function documentTarget(vscode, document) {
  if (document.uri.scheme !== 'file') return;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder || folder.uri.scheme !== 'file') return;
  const relativePath = path.relative(folder.uri.fsPath, document.uri.fsPath).split(path.sep).join('/');
  const match = /^schemas\/([\p{L}_][\p{L}\p{N}_]*)\/types\/([\p{L}_][\p{L}\p{N}_]*)\.jox$/u.exec(relativePath);
  if (match) return {folder, relativePath, identity: {schema: match[1], name: match[2]}};
}

function registerReorganisationHints(vscode, context, working, read = readWorkingRevisionFile) {
  if (!vscode.window.onDidChangeVisibleTextEditors) return;
  const collection = vscode.languages.createDiagnosticCollection?.('jade-reorganisation');
  if (!collection) return;
  // Only visible source files. One bounded read per file per checked Working revision.
  const visible = new Map();
  const diagnostic = (range, message) => {
    const item = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Information);
    item.source = 'Jade reorganisation';
    return item;
  };
  const unknown = () => diagnostic(new vscode.Range(0, 0, 0, 1),
    'Reorganisation impact unknown. Save or set aside your edits before running Check Saved Changes in the Jade Working Changes view.');
  const schedule = (entry, delay = 200) => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void update(entry); }, delay);
  };
  async function update(entry) {
    const {document, folder, identity, relativePath, key} = entry;
    if (visible.get(key) !== entry || !document.isDirty) return;
    const version = document.version, baseline = working.baseline(folder);
    const isCurrent = () => visible.get(key) === entry && document.isDirty &&
      version === document.version && baseline === working.baseline(folder);
    let original;
    if (baseline) {
      if (entry.cached?.baseline !== baseline) {
        entry.cached = {baseline, contents: (async () => {
          const git = (await vscode.extensions.getExtension('vscode.git')?.activate())?.getAPI(1)?.git.path;
          return git ? read(folder, baseline.checkoutRoot, baseline.diffBaseCommit, relativePath, git) : undefined;
        })().catch(() => undefined)};
      }
      original = await entry.cached.contents;
    }
    if (!isCurrent()) return;
    const text = document.getText();
    const result = compareDeclarations(identity, original, text.length <= maxSourceLength ? text : undefined);
    const items = result.state === 'unknown' ? [unknown()] : result.hints.map(hint =>
      diagnostic(new vscode.Range(document.positionAt(hint.start), document.positionAt(hint.end)),
        `${hint.message} May require reorganisation (last checked Working revision ${baseline.diffBaseCommit.slice(0, 12)}). Not a publish assessment.`));
    collection.set(document.uri, items);
  }
  function refreshEditors(editors) {
    const next = new Set();
    for (const {document} of editors) {
      const target = documentTarget(vscode, document), key = document.uri.toString();
      if (!target) continue;
      next.add(key);
      if (visible.get(key)?.document === document) continue;
      remove(key);
      const entry = {document, key, ...target, observedBaseline: working.baseline(target.folder)};
      visible.set(key, entry);
      if (document.isDirty) schedule(entry, 0);
    }
    for (const key of visible.keys()) if (!next.has(key)) remove(key);
  }
  function clear(entry) {
    clearTimeout(entry.timer);
    collection.delete(entry.document.uri);
  }
  function remove(key) {
    const entry = visible.get(key);
    if (entry) clear(entry);
    visible.delete(key);
  }
  function documentChanged(document) {
    const entry = visible.get(document.uri.toString());
    if (entry?.document !== document) return;
    clear(entry);
    if (document.isDirty) schedule(entry);
  }
  context.subscriptions.push(collection,
    vscode.window.onDidChangeVisibleTextEditors(refreshEditors),
    vscode.workspace.onDidChangeTextDocument(({ document }) => documentChanged(document)),
    vscode.workspace.onDidSaveTextDocument(documentChanged),
    vscode.workspace.onDidCloseTextDocument(document => remove(document.uri.toString())),
    working.onDidChangeBaseline(() => {
      for (const entry of visible.values()) {
        const baseline = working.baseline(entry.folder);
        if (entry.observedBaseline === baseline) continue;
        entry.observedBaseline = baseline;
        entry.cached = undefined;
        documentChanged(entry.document);
      }
    }),
    {dispose() { for (const entry of visible.values()) clearTimeout(entry.timer); visible.clear(); }});
  refreshEditors(vscode.window.visibleTextEditors ?? []);
}

module.exports = { documentTarget, registerReorganisationHints };
