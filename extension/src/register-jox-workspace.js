'use strict';
const { bindWorkingHierarchy } = require('./NativeClassCatalogue');
const { ClassWorkspaceCopilot } = require('./ClassWorkspaceCopilot');
const { jadeLanguageGuidance } = require('./jade-language-guidance');
const { NativeSourceWorkspace } = require('./NativeSourceWorkspace');
const { registerNativeSourceExplorer } = require('./native-source-explorer');
const { registerNativeSourceLanguage } = require('./native-source-language');
const { registerNativeSourceTesting } = require('./native-source-testing');

function registerJoxWorkspace(vscode, context, options) {
  const workspace = new NativeSourceWorkspace({ vscode, client: options.client, configFor: options.configFor });
  workspace.register(context);
  const copilot = new ClassWorkspaceCopilot(vscode, { guidance: jadeLanguageGuidance(vscode, context.extensionUri) });
  const language = registerNativeSourceLanguage(vscode, context, workspace);
  const classWorkspaces = require('./native-class-workspaces').registerNativeClassWorkspaces(vscode, context, workspace, {
    back: row => row.saved && !row.saved.openedFromSourceCatalogue
      ? vscode.commands.executeCommand('jadeNative.classes.focus') : classCatalogue.show(),
    instances: row => options.instances?.(row),
    suggestWithCopilot: request => copilot.suggest(request),
    navigateSavedMethod: language.navigateSavedMethod
  });
  const classView = registerNativeSourceExplorer(vscode, context, workspace, classWorkspaces);
  const classCatalogue = require('./native-source-catalogue').registerNativeSourceCatalogue(vscode, context, workspace, classWorkspaces);
  const diagnostics = vscode.languages.createDiagnosticCollection?.('jade-native');
  const reporter = diagnostics && new (require('./NativeSourceDiagnostics').NativeSourceDiagnostics)(vscode, diagnostics);
  if (reporter) context.subscriptions.push(diagnostics, reporter);
  const reportDiagnostic = (project, result) => reporter?.report(project, result);
  const testing = registerNativeSourceTesting(vscode, context, workspace, {
    reportDiagnostic,
    openProfileMethod: (project, row) => classWorkspaces.openWorkingClass(project, { schema: row.schema, name: row.class },
      { member: { kind: 'method', name: row.method } })
  });
  require('./native-source-debugger').registerNativeSourceDebugger(vscode, context, workspace, options.client, { reportDiagnostic, activeDocument:classWorkspaces.activeDocument });
  const output = vscode.window.createOutputChannel('Jade Source');
  context.subscriptions.push(output, workspace.onDidChangeSource(project => Promise.all([
    classView.changed(project), classCatalogue.changed(project), testing.refreshProject?.(project)
  ])));
  workspace.reportError = error => output.appendLine(error.message);
  workspace.reportProgress = text => { output.show(true); output.appendLine(text); };
  const commands = require('./native-source-commands').registerNativeSourceCommands(vscode, context, workspace, testing, { reportDiagnostic });
  const workingChanges = require('./working-changes-view').registerWorkingChangesView(vscode, context, workspace);
  require('./reorganisation-editor-hints').registerReorganisationHints(vscode, context, workingChanges);
  require('./jox-workspace-sync').registerJoxWorkspaceSync(vscode, context, workspace);
  const workspaces = vscode.notebooks && require('./native-source-workspaces').registerNativeSourceWorkspaces(
    vscode, context, workspace, options.client, options.workingSchemaChoices);
  const bindWorkingInspector = inspector => {
    classView.bindWorkingInspector(inspector);
    classCatalogue.bindWorkingInspector(inspector);
    classWorkspaces.bindWorkingHierarchy?.(async (project, identity) => {
      const binding = inspector.workingCatalogue(project.folder);
      if (!binding) return;
      const selected = await binding.findClass(identity);
      if (selected && binding.isCurrent()) return bindWorkingHierarchy(binding, selected);
    });
  };
  return { workspace, classView: { ...classView, bindWorkingInspector, workspaces: classWorkspaces, catalogue: classCatalogue }, language, testing, workspaces, commands, workingChanges, nativeTests: options.client };
}
module.exports = { registerJoxWorkspace };
