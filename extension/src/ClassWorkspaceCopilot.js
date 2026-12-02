'use strict';

class ClassWorkspaceCopilot {
  constructor(vscode) {
    this.vscode = vscode;
  }

  async suggest({ text, prompt, token, isCurrent }) {
    const { lm, LanguageModelChatMessage } = this.vscode;
    const [model] = await lm?.selectChatModels({ vendor: 'copilot' }) || [];
    if (!model || !LanguageModelChatMessage)
      throw Error('Copilot is unavailable. Enable GitHub Copilot Chat and sign in.');
    if (token.isCancellationRequested || !isCurrent()) return;
    const messages = [
      LanguageModelChatMessage.User('Edit only the supplied Jade method according to the request. Return the complete replacement method source as plain text, without explanation or Markdown. Preserve the method signature and identity.'),
      LanguageModelChatMessage.User(JSON.stringify({ request: prompt, source: text })),
    ];
    if (model.countTokens && await model.countTokens(messages[1], token) >= model.maxInputTokens - 512)
      throw Error('The selected method is too large for this Copilot model.');
    if (token.isCancellationRequested || !isCurrent()) return;
    const response = await model.sendRequest(messages, {}, token);
    let replacement = '';
    for await (const chunk of response.text) {
      if (token.isCancellationRequested || !isCurrent()) return;
      replacement += chunk;
      if (replacement.length > 262144) throw Error('Copilot returned a replacement that is too large.');
    }
    replacement = replacement.replace(/^\s*```[^\r\n]*\r?\n([\s\S]*?)\r?\n```\s*$/u, '$1');
    if (!replacement.trim()) throw Error('Copilot returned an empty suggestion.');
    return replacement;
  }

}

module.exports = { ClassWorkspaceCopilot };
