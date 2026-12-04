'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ClassWorkspaceCopilot } = require('../../extension/src/ClassWorkspaceCopilot');
const { jadeLanguageGuidance } = require('../../extension/src/jade-language-guidance');

test('uses the five exact installed Jade guidance resources with the skill first', () => {
  const vscode = { Uri: { joinPath: (...segments) => segments.join('/') } };
  assert.deepEqual(jadeLanguageGuidance(vscode, 'extension'), [
    'extension/skills/jade-language/SKILL.md',
    'extension/skills/jade-language/references/language-reference.md',
    'extension/skills/jade-language/references/syntax-reference.md',
    'extension/skills/jade-language/references/primitive-types.md',
    'extension/skills/jade-language/references/language-syntax.md'
  ]);
});

test('requests a Copilot suggestion with only the selected source and user prompt', async () => {
  const requests = [];
  const service = new ClassWorkspaceCopilot({
    lm: { async selectChatModels(selector) {
      assert.deepEqual(selector, { vendor: 'copilot' });
      return [{ async sendRequest(messages) {
        requests.push(messages);
        return { text: (async function* () { yield '```jade\nrun();'; yield '\n```'; })() };
      } }];
    } },
    LanguageModelChatMessage: { User: value => value },
  });
  const result = await service.suggest({ text: 'run();', prompt: 'Improve the method',
    token: { isCancellationRequested: false }, isCurrent: () => true });
  assert.equal(result, 'run();');
  assert.deepEqual(JSON.parse(requests[0][1]), { request: 'Improve the method', source: 'run();' });
});

test('a changed edit target cannot send source after model selection', async () => {
  let current = true;
  const service = new ClassWorkspaceCopilot({
    lm: { async selectChatModels() {
      current = false;
      return [{ sendRequest() { assert.fail('A stale method was sent to Copilot'); } }];
    } },
    LanguageModelChatMessage: { User: value => value },
  });
  assert.equal(await service.suggest({ text: 'run();', prompt: 'Edit it', token: {}, isCurrent: () => current }), undefined);
});

test('reports missing Copilot models without requiring model access for manual edits', async () => {
  const service = new ClassWorkspaceCopilot({ lm: { selectChatModels: async () => [] } });
  await assert.rejects(service.suggest({ text: 'run();', prompt: 'Edit it', token: {}, isCurrent: () => true }), /Copilot is unavailable/);
});

test('includes bundled Jade references and counts every message in the selected-method chat request', async () => {
  const files = new Map([['skill', 'Jade language guidance'], ['syntax', 'Native method syntax']]);
  const counted = [], read = [], sent = [];
  const service = new ClassWorkspaceCopilot({
    workspace: { fs: {
      async stat(uri) { return { size: Buffer.byteLength(files.get(uri)) }; },
      async readFile(uri) { read.push(uri); return Buffer.from(files.get(uri)); }
    } },
    lm: { selectChatModels: async () => [{
      maxInputTokens: 1000,
      async countTokens(message) { counted.push(message); return 80; },
      async sendRequest(messages) { sent.push(messages); return { text: ['run();'] }; }
    }] },
    LanguageModelChatMessage: { User: value => value }
  }, { guidance: [...files.keys()] });
  assert.equal(await service.suggest({ text: 'run();', prompt: 'Edit', token: {}, isCurrent: () => true }), 'run();');
  assert.deepEqual(read, [...files.keys()]);
  assert.deepEqual(new Set(counted), new Set(sent[0]));
  assert.match(sent[0].slice(1, -1).join('\n'), /Jade language guidance[\s\S]*Native method syntax/);
  assert.deepEqual(JSON.parse(sent[0].at(-1)), { request: 'Edit', source: 'run();' });
});

test('prioritizes the skill and keeps a method request working when longer references exceed model budget', async () => {
  const sent = [];
  const service = new ClassWorkspaceCopilot({
    workspace: { fs: { stat: async () => ({ size: 5 }), readFile: async uri => Buffer.from(uri) } },
    lm: { selectChatModels: async () => [{
      maxInputTokens: 1000, countTokens: async message => message.endsWith('skill') ? 60 : 200,
      async sendRequest(messages) { sent.push(messages); return { text: ['run();'] }; }
    }] },
    LanguageModelChatMessage: { User: value => value }
  }, { guidance: ['skill', 'reference'] });
  assert.equal(await service.suggest({ text: 'run();', prompt: 'Edit', token: {}, isCurrent: () => true }), 'run();');
  assert.equal(sent[0].length, 3);
  assert.match(sent[0][1], /skill$/);
  assert.doesNotMatch(sent[0][1], /reference$/);
});

test('checks bundled file size before reading and stops when a guidance read becomes stale', async () => {
  let current = true;
  const fs = {
    stat: async () => ({ size: 1024 * 1024 }),
    readFile() { assert.fail('An oversized guidance file was read'); }
  };
  let sent = 0;
  const service = new ClassWorkspaceCopilot({
    workspace: { fs },
    lm: { selectChatModels: async () => [{
      maxInputTokens: 1000, countTokens: async () => 20,
      async sendRequest() { sent++; return { text: ['run();'] }; }
    }] },
    LanguageModelChatMessage: { User: value => value }
  }, { guidance: ['skill', 'syntax'] });
  const request = { text: 'run();', prompt: 'Edit', token: {}, isCurrent: () => current };
  assert.equal(await service.suggest(request), 'run();');
  assert.equal(sent, 1);
  fs.stat = async uri => { assert.equal(uri, 'skill'); return { size: 4 }; };
  fs.readFile = async () => { current = false; return Buffer.from('Jade'); };
  assert.equal(await service.suggest(request), undefined);
  assert.equal(sent, 1);
});
