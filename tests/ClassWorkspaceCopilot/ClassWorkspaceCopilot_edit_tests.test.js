'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ClassWorkspaceCopilot } = require('../../extension/src/ClassWorkspaceCopilot');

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
