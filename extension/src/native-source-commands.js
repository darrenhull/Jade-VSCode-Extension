'use strict';
const { jadeSourceUri } = require('./active-jade-source');
const { confirmWorkingChanges } = require('./working-changes-review');
const { workingCompilerErrorLines } = require('./compiler-diagnostic-presentation');
function registerNativeSourceCommands(vscode, context, workspace, testing, { reportDiagnostic = () => {} } = {}) {
  const output = vscode.window.createOutputChannel('Jade Compile');
  context.subscriptions.push(output);
  const source = value => {
    if (value?.project && value.entity?.id) {
      if (workspace.project(value.project.folder) !== value.project) throw Error('The selected source project changed.');
      return { project: value.project, entityId: value.entity.id };
    }
    const uri = jadeSourceUri(vscode, value);
    if (uri?.scheme !== 'jade-source') throw Error('Open a source member from Object Explorer first.');
    const { project, document } = workspace.record(uri);
    return { project, entityId: document.entityId, uri };
  };
  const build = async value => {
    const selected = source(value);
    output.show(true);
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Building saved Jade changes', cancellable: true }, async (_progress, token) => {
      const result = await workspace.execute(selected.project, 'build', { entityIds: [selected.entityId] }, { token, output: text => output.append(text) });
      reportDiagnostic(selected.project, result);
      if (result.report?.error) output.appendLine(result.report.error);
      return result;
    });
  };
  for (const command of ['jadeNative.compileClass', 'jadeNative.buildWorkspace', 'jadeNative.checkFile'])
    context.subscriptions.push(vscode.commands.registerCommand(command, build));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.applyWorkingChanges', async target => {
    const folders = workspace.folders();
    if (!folders.length) throw Error('Open a Jade project before applying saved changes.');
    const active = vscode.window.activeTextEditor?.document.uri;
    const selected = active && vscode.workspace.getWorkspaceFolder(active);
    const folder = target ? folders.find(candidate => candidate.uri.toString() === target.toString()) :
      folders.find(candidate => candidate.uri.toString() === selected?.uri.toString()) ||
      (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose the Jade project to update' }));
    if (!folder && target) throw Error('This Jade project is no longer open.');
    if (!folder) return;
    const project = workspace.project(folder);
    output.show(true);
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Apply Working Changes', cancellable: true },
      async (progress, token) => {
        let declined = false;
        progress.report?.({ message: 'Checking saved changes against Working' });
        const result = await workspace.applyWorkingChanges(project, {
          token, output: text => output.append(text), ...(target ? { includeWorkingChanges: true } : {}),
          reviewWorkingChanges: async proposal => {
            const accepted = await confirmWorkingChanges(vscode, proposal, { run: false });
            declined = !accepted;
            if (accepted) progress.report?.({ message: 'Applying the reviewed changes to Working' });
            return accepted;
          }
        });
        reportDiagnostic(project, result);
        if (result.report?.error) output.appendLine(result.report.error);
        for (const line of workingCompilerErrorLines(result.report)) output.appendLine(line);
        if (result.passed) void vscode.window.showInformationMessage(result.report.appliedWorkingChanges
          ? 'Applied saved Jade changes to Working.' : 'Working already matches the saved Jade checkout.');
        else if (!result.cancelled && !declined && result.report?.error) void vscode.window.showErrorMessage(result.report.error);
        return result;
      });
  }));
  const runTests = async (value, methods) => {
    const selected = source(value);
    if (!testing.runFile) throw Error('Jade test discovery is unavailable in this host.');
    return testing.runFile(selected.uri || await selected.project.files.open(selected.entityId), methods);
  };
  for (const command of ['jadeNative.runLocalTests', 'jadeNative.executeLocalTests'])
    context.subscriptions.push(vscode.commands.registerCommand(command, runTests));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.showReferences', () => {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.languageId !== 'jade-jox' || document.uri.scheme !== 'file')
      throw Error('Open a saved JOX method or use Find All References in Class Workspace.');
    return vscode.commands.executeCommand('editor.action.referenceSearch.trigger');
  }));
  // Keep unqualified actions explicit rather than falling through to the CLS
  // loader, legacy baseline pipeline or a different database target.
  const unavailable = new Map([
    ['jadeNative.publishClass', 'JOX publication is not yet supported by the bundled native provider.'],
    ['jadeNative.publishWorkspace', 'JOX publication is not yet supported by the bundled native provider.'],
    ['jadeNative.publishChangedFiles', 'JOX publication is not yet supported by the bundled native provider.'],
    ['jadeNative.pullSelectedClassFromSource', 'JOX extraction is not yet supported by the bundled native provider.'],
    ['jadeNative.extractAllSources', 'JOX extraction is not yet supported by the bundled native provider.'],
    ['jadeNative.verifyWorkingSourceBaseline', 'JOX uploads saved changes directly; the legacy CLS baseline verification action is unavailable.'],
    ['jadeNative.showCallHierarchy', 'Project call hierarchy is not yet supplied by the native source provider.']
  ]);
  for (const [command, message] of unavailable) context.subscriptions.push(vscode.commands.registerCommand(command, () => { throw Error(message); }));
  return { build, runTests };
}
module.exports = { registerNativeSourceCommands };
