'use strict';
// The existing Tools view contains command metadata only. Native project
// discovery and operations remain owned by the registered JOX commands.
function registerJoxTools(vscode, context) {
  const actions = [
    ['Set Up Project', 'jadeNative.setupProject', 'folder-open'],
    ['Apply Working Changes', 'jadeNative.applyWorkingChanges', 'diff-modified'],
    ['Detect Runtime Settings', 'jadeNative.discover', 'settings-gear'],
    ['Refresh Object Explorer', 'jadeNative.refreshClassView', 'refresh'],
    ['Refresh Tests', 'jadeNative.refreshTests', 'testing-run-icon'],
    ['Scratch Pad', 'jadeNative.newWorkspace', 'notebook',
      'Open a Scratch Pad. Running code requires a compatible configured Jade runtime.']
  ];
  const provider = {
    getTreeItem: row => row,
    getChildren: parent => parent ? [] : actions.map(([label, command, icon, tooltip]) => {
      const row = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      row.id = command;
      row.command = { command, title: label };
      row.iconPath = new vscode.ThemeIcon(icon);
      if (tooltip) row.tooltip = tooltip;
      return row;
    })
  };
  const view = vscode.window.createTreeView('jadeNative.tools', { treeDataProvider: provider });
  context.subscriptions.push(view);
  return { provider, view };
}
module.exports = { registerJoxTools };
