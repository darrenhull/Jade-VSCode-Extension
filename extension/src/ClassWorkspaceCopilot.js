'use strict';

class ClassWorkspaceCopilot {
  constructor(vscode) {
    this.vscode = vscode;
  }

  async edit(editor) {
    const { commands, window } = this.vscode;
    const document = editor?.document;
    const uri = document?.uri;
    if (uri?.scheme !== 'file' || !/\.jox$/i.test(uri.fsPath))
      throw Error('Open saved JOX in the VS Code editor before starting inline chat.');
    const version = document.version, selection = editor.selection;
    const available = await commands.getCommands(true);
    if (window.activeTextEditor !== editor)
      throw Error('Editor focus changed. Select Edit with Copilot again to use this member.');
    if (editor.document !== document || document.version !== version || (selection && !selection.isEqual(editor.selection)))
      throw Error('Source or selection changed. Select Edit with Copilot again to use this member.');
    if (!available.includes('inlineChat.start')) {
      await window.showInformationMessage('Inline chat is unavailable. Enable GitHub Copilot Chat and sign in to use Edit with Copilot.');
      return { opened: false };
    }
    await commands.executeCommand('inlineChat.start', { autoSend: false });
    return { opened: true };
  }
}

module.exports = { ClassWorkspaceCopilot };
