'use strict';

const MAX_GUIDANCE_FILE_BYTES = 32 * 1024;
const MAX_GUIDANCE_BYTES = 96 * 1024;
const RESPONSE_TOKEN_RESERVE = 512;

class ClassWorkspaceCopilot {
  constructor(vscode, { guidance = [] } = {}) {
    this.vscode = vscode;
    this.guidance = [...guidance];
  }

  async guidanceMessages(model, budget, current, token) {
    const { workspace, FileType, LanguageModelChatMessage } = this.vscode;
    const fs = workspace?.fs;
    if (!fs) return [];
    const messages = [];
    let bytesRead = 0;
    for (const uri of this.guidance) {
      if (!current() || budget <= 0 || bytesRead >= MAX_GUIDANCE_BYTES) break;
      const limit = Math.min(MAX_GUIDANCE_FILE_BYTES, MAX_GUIDANCE_BYTES - bytesRead);
      let value;
      try {
        const stat = await fs.stat(uri);
        if (!current()) break;
        if (stat.type & FileType?.SymbolicLink || !Number.isSafeInteger(stat.size) || stat.size < 1 || stat.size > limit) continue;
        const bytes = await fs.readFile(uri);
        if (!current()) break;
        bytesRead += bytes.byteLength;
        if (bytes.byteLength > limit) break;
        value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        // Guidance is optional if an installed resource is missing or unreadable.
        continue;
      }
      const message = LanguageModelChatMessage.User('Bundled Jade language reference:\n' + value);
      const tokens = await model.countTokens(message, token);
      if (!current()) break;
      if (tokens < budget) {
        messages.push(message);
        budget -= tokens;
      }
    }
    return messages;
  }

  async suggest({ text, prompt, token, isCurrent }) {
    const { lm, LanguageModelChatMessage } = this.vscode;
    const current = () => !token?.isCancellationRequested && isCurrent();
    if (!current()) return;
    const [model] = await lm?.selectChatModels({ vendor: 'copilot' }) || [];
    if (!current()) return;
    if (!model || !LanguageModelChatMessage)
      throw Error('Copilot is unavailable. Enable GitHub Copilot Chat and sign in.');
    const instructions = LanguageModelChatMessage.User('Edit only the supplied Jade New Zealand method according to the request. Use bundled language guidance when provided. Return the complete replacement method source as plain text, without explanation or Markdown. Preserve the method signature and identity.');
    const selected = LanguageModelChatMessage.User(JSON.stringify({ request: prompt, source: text }));
    let guidance = [];
    if (model.countTokens && Number.isSafeInteger(model.maxInputTokens)) {
      const instructionsCount = await model.countTokens(instructions, token);
      if (!current()) return;
      const selectedCount = await model.countTokens(selected, token);
      if (!current()) return;
      const budget = model.maxInputTokens - RESPONSE_TOKEN_RESERVE - instructionsCount - selectedCount;
      if (budget <= 0) throw Error('The selected method is too large for this Copilot model.');
      guidance = await this.guidanceMessages(model, budget, current, token);
    }
    if (!current()) return;
    const response = await model.sendRequest([instructions, ...guidance, selected], {}, token);
    let replacement = '';
    for await (const chunk of response.text) {
      if (!current()) return;
      replacement += chunk;
      if (replacement.length > 262144) throw Error('Copilot returned a replacement that is too large.');
    }
    if (!current()) return;
    replacement = replacement.replace(/^\s*```[^\r\n]*\r?\n([\s\S]*?)\r?\n```\s*$/u, '$1');
    if (!replacement.trim()) throw Error('Copilot returned an empty suggestion.');
    return replacement;
  }

}

module.exports = { ClassWorkspaceCopilot };
