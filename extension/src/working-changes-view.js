'use strict';

const path = require('node:path');
const { workingChangesProposal, displayPath } = require('./working-changes-review');
const { exactCommit, registerWorkingChangesDiff } = require('./working-changes-diff');

function workingChangesStatus(result) {
  const report = result?.report;
  if (!report || result.cancelled || result.timedOut) return { state: 'unchecked' };
  const workingCommit = exactCommit(report.workingCommit) ? report.workingCommit : undefined;
  const checkoutCommit = exactCommit(report.checkoutCommit) ? report.checkoutCommit : undefined;
  const recovery = report.pendingRecovery;
  const pendingRecovery = ['setup', 'linkedDelta'].includes(recovery?.mode) && exactCommit(recovery.commit) ? recovery : undefined;
  const commits = { workingCommit, checkoutCommit, pendingRecovery };
  if (report.recoveryState === 'pending' || pendingRecovery) return { ...commits, state: 'recovery', canApply: false };

  const proposal = workingChangesProposal(result);
  const { changedPaths: paths, changedPathCount: count, omittedChangedPathCount: omitted } = report;
  const expanded = Array.isArray(paths) && paths.length <= 250 && paths.every(displayPath) &&
    new Set(paths).size === paths.length && Number.isSafeInteger(count) && Number.isSafeInteger(omitted) &&
    omitted >= 0 && count === paths.length + omitted && typeof report.changedPathsComplete === 'boolean';
  if (proposal) return { ...commits, state: 'changes', canApply: true,
    ...(expanded ? { paths, count, omitted } : proposal),
    ...(workingCommit && report.diffBaseCommit === workingCommit ? { diffBaseCommit: workingCommit } : {}),
    checkoutRoot: typeof report.checkoutRoot === 'string' && path.isAbsolute(report.checkoutRoot) ? report.checkoutRoot : undefined };
  if (result.passed === true && typeof report.appliedWorkingChanges === 'boolean') return { ...commits, state: 'current',
    ...(workingCommit && report.diffBaseCommit === workingCommit && typeof report.checkoutRoot === 'string' &&
        path.isAbsolute(report.checkoutRoot) ? { diffBaseCommit: workingCommit, checkoutRoot: report.checkoutRoot } : {}) };
  if (report.reason === 'savedCheckoutNotApplied') return { ...commits, state: 'unlinked' };
  return { ...commits, state: result.passed ? 'unchecked' : 'unavailable' };
}

function registerWorkingChangesView(vscode, context, workspace) {
  const checkCommand = 'jadeNative.checkWorkingChanges';
  const applyCommand = 'jadeNative.applyWorkingChangesFromView';
  const diffCommand = 'jadeNative.openWorkingChangeDiff';
  const files = registerWorkingChangesDiff(vscode, context);
  const events = new vscode.EventEmitter();
  const byFolder = new Map();
  const key = folder => folder.uri.toString();
  const current = folder => workspace.folders().find(candidate => key(candidate) === key(folder));
  const command = (id, title, ...args) => ({ command: id, title, arguments: args });
  const row = (label, icon, description, action, extra) => ({ label, icon, description, action, ...extra });

  async function load(folder, explicit = false) {
    const id = key(folder);
    const earlier = byFolder.get(id);
    if (earlier?.loading || (!explicit && earlier)) return;
    const entry = { loading: true, status: earlier?.status };
    byFolder.set(id, entry);
    events.fire();
    try {
      const project = workspace.project(folder);
      const result = explicit
        ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking saved Jade changes', cancellable: true },
          (_progress, token) => workspace.applyWorkingChanges(project, { token, includeWorkingChanges: true, baselinePreview: true }))
        : await project.provider.workingChangesStatus();
      entry.status = result?.cancelled ? earlier?.status : workingChangesStatus(result);
      entry.checked = result?.cancelled ? earlier?.checked : explicit;
    } catch {
      entry.status = { state: explicit ? 'unavailable' : 'unchecked' };
    } finally {
      entry.loading = false;
      events.fire();
    }
  }

  function statusRows(folder) {
    if (view.visible && !byFolder.has(key(folder))) void load(folder);
    const entry = byFolder.get(key(folder));
    const status = entry?.status || { state: 'unchecked' };
    const checked = entry?.loading ? 'Checking…' : {
      unchecked: 'Saved changes have not been checked', current: 'Working matches the saved checkout',
      recovery: 'Interrupted Working deployment', unlinked: 'Working and the saved checkout differ',
      unavailable: 'Working status is unavailable', changes: status.count
        ? `${status.count} changed ${status.count === 1 ? 'path' : 'paths'}` : 'Saved checkout revision needs applying'
    }[status.state];
    const result = [row(checked, status.state === 'recovery' ? 'warning' : 'info', entry?.checked && !entry.loading ? 'last check' : undefined)];
    if (status.workingCommit) result.push(row('Working revision', 'git-commit', status.workingCommit.slice(0, 12), undefined, { tooltip: status.workingCommit }));
    if (status.checkoutCommit) result.push(row('Saved checkout HEAD', 'git-commit', status.checkoutCommit.slice(0, 12), undefined, { tooltip: status.checkoutCommit }));
    if (status.state === 'recovery') {
      result.push(row('Resume with Set Up Project', 'debug-restart', status.pendingRecovery?.commit.slice(0, 12),
        command('jadeNative.setupProject', 'Set Up Project', folder.uri)));
    } else if (status.state === 'unlinked') {
      result.push(row('Review Working in Set Up Project', 'folder-open', undefined, command('jadeNative.setupProject', 'Set Up Project', folder.uri)));
    }
    if (!entry?.loading) {
      result.push(row('Check Saved Changes', 'refresh', undefined, command(checkCommand, 'Check Saved Changes', folder)));
      if (status.canApply) result.push(row('Apply Working Changes', 'diff-modified', undefined, command(applyCommand, 'Apply Working Changes', folder)));
    }
    for (const file of status.paths || []) result.push(row(path.posix.basename(file), 'file', path.posix.dirname(file),
      status.diffBaseCommit && status.checkoutRoot && /\.jox$/iu.test(file) ? command(diffCommand, 'Open Working Diff', folder, file) : undefined,
      { tooltip: file, path: file }));
    if (status.omitted) result.push(row(`${status.omitted} additional paths omitted`, 'ellipsis'));
    return result;
  }

  const provider = {
    onDidChangeTreeData: events.event,
    getChildren: item => {
      if (item) return item.folder && current(item.folder) ? statusRows(item.folder) : [];
      const folders = workspace.folders();
      if (folders.length === 1) return statusRows(folders[0]);
      return folders.map(folder => row(folder.name, 'folder', undefined, undefined, { folder }));
    },
    getTreeItem: data => Object.assign(new vscode.TreeItem(data.label, data.folder
      ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None), {
      iconPath: new vscode.ThemeIcon(data.icon), description: data.description, tooltip: data.tooltip, command: data.action
    })
  };
  const view = vscode.window.createTreeView('jadeNative.workingChanges', { treeDataProvider: provider });
  const visibility = view.onDidChangeVisibility?.(() => { if (view.visible) events.fire(); });
  if (visibility) context.subscriptions.push(visibility);
  context.subscriptions.push(view, events,
    vscode.commands.registerCommand(checkCommand, async folder => {
      folder = folder ? current(folder) : workspace.folders().length === 1 ? workspace.folders()[0]
        : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose the Jade project to check' });
      if (folder && current(folder)) return load(folder, true);
    }),
    vscode.commands.registerCommand(applyCommand, async folder => {
      if (!current(folder) || !byFolder.get(key(folder))?.status?.canApply) return;
      const entry = byFolder.get(key(folder));
      const result = await vscode.commands.executeCommand('jadeNative.applyWorkingChanges', folder.uri);
      if (byFolder.get(key(folder)) === entry && result && !result.cancelled) {
        entry.status = workingChangesStatus(result);
        entry.checked = true;
        entry.baselineInvalidated = false;
        events.fire();
      }
    }),
    vscode.commands.registerCommand(diffCommand, async (folder, relativePath) => {
      if (!current(folder)) return;
      const entry = byFolder.get(key(folder));
      const status = entry?.status;
      if (entry?.loading || !status?.paths?.includes(relativePath) || !status.diffBaseCommit || !status.checkoutRoot) return;
      const isCurrent = () => current(folder) && byFolder.get(key(folder)) === entry && entry.status === status;
      return files(folder, status, relativePath, isCurrent);
    }));
  const workspaceChanged = vscode.workspace.onDidChangeWorkspaceFolders?.(() => {
    const open = new Set(workspace.folders().map(key));
    for (const id of byFolder.keys()) if (!open.has(id)) byFolder.delete(id);
    events.fire();
  });
  if (workspaceChanged) context.subscriptions.push(workspaceChanged);
  const configChanged = vscode.workspace.onDidChangeConfiguration?.(event => {
    let changed = false;
    for (const folder of workspace.folders()) if (event.affectsConfiguration('jadeNative', folder.uri))
      changed = byFolder.delete(key(folder)) || changed;
    if (changed) events.fire();
  });
  if (configChanged) context.subscriptions.push(configChanged);
  return {
    view,
    onDidChangeBaseline: events.event,
    baseline(folder) {
      if (!current(folder)) return;
      const entry = byFolder.get(key(folder));
      const status = entry?.status;
      if (entry?.checked && !entry.loading && !entry.baselineInvalidated && status?.diffBaseCommit && status.checkoutRoot)
        return status;
    },
    invalidateBaseline() {
      // In-flight checks cannot restore a pre-operation Working revision.
      for (const [id, entry] of byFolder) {
        if (!entry.loading && !entry.status?.diffBaseCommit) continue;
        byFolder.set(id, { status: entry.status, checked: entry.checked, baselineInvalidated: true });
      }
      events.fire();
    }
  };
}

module.exports = { workingChangesStatus, registerWorkingChangesView };
