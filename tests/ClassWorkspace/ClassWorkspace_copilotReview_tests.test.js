'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ui = require('../../extension/media/class-workspace');
const { createClassWorkspaces } = require('../../extension/src/class-workspace');

test('in-pane review reports every changed line with its old or new position', () => {
  const diff = ui.copilotLineDiff('start\r\nold\r\nkeep\r\nremove\r\nend', 'start\nnew\nkeep\nend\nappend');
  assert.deepEqual(diff, { expanded: false, blocks: [
    { kind: 'removed', line: 2, lines: ['old'] },
    { kind: 'added', line: 2, lines: ['new'] },
    { kind: 'removed', line: 4, lines: ['remove'] },
    { kind: 'added', line: 5, lines: ['append'] }
  ] });
  assert.deepEqual(ui.copilotLineDiff('a\r\nb', 'a\nb').blocks, []);
});

test('large proposals retain all affected lines without expanding the line-match work', () => {
  const old = Array.from({ length: 3000 }, (_, index) => 'old' + index);
  const latest = Array.from({ length: 3000 }, (_, index) => 'new' + index);
  assert.deepEqual(ui.copilotLineDiff(['start', ...old, 'end'].join('\n'), ['start', ...latest, 'end'].join('\n')), {
    expanded: true, blocks: [{ kind: 'removed', line: 2, lines: old }, { kind: 'added', line: 2, lines: latest }]
  });
});

test('Ctrl+I belongs only to the focused writable inline method', () => {
  const content = {}, editor = { contains: value => value === content };
  const event = { key: 'i', ctrlKey: true, target: { closest: selector => selector === '.cm-content[contenteditable="true"]' ? content : undefined } };
  assert.equal(ui.ownsInlineCopilotShortcut(event, editor), true);
  for (const different of [{ ctrlKey: false }, { shiftKey: true }, { repeat: true }, { target: { closest: () => ({}) } }, { target: {} }])
    assert.equal(ui.ownsInlineCopilotShortcut({ ...event, ...different }, editor), false);
});

test('the host reviews the exact original and proposed method and protects its signature and request identity', async () => {
  const uri = 'file:///example/Model.jox';
  const doc = { version: 1, uri: { toString: () => uri }, isDirty: true, save: () => assert.fail('Apply must not save the file.') };
  const member = { id: 'run', kind: 'method', name: 'run', owner: 'Model' };
  const original = 'run(left: Integer; right: Integer): Integer;\r\nbegin\r\n return left;\r\nend;';
  const replacement = 'run(left: Integer; right: Integer): Integer;\nbegin\n return left + right;\nend;';
  let proposed = replacement, receive;
  const sent = [], edited = [];
  const shell = createClassWorkspaces({ Uri: { joinPath: () => uri },
    CancellationTokenSource: class { token = {}; cancel() {} dispose() {} } }, { extensionUri: {} }, {
    load: async () => ({ groups: [{ items: [member] }], total: 1 })
  });
  const panel = { active: true, webview: { cspSource: 'fixture:', asWebviewUri: value => value,
    postMessage: async value => { sent.push(value); return true; }, onDidReceiveMessage: listener => { receive = listener; return { dispose() {} }; } },
    onDidDispose: () => ({ dispose() {} }) };
  const view = shell.attach({ panel, document: doc, row: { owner: 'Model', file: uri }, selectedId: member.id,
    services: { currentDocument: () => doc, canEditMember: () => true,
      memberPreview: () => ({ version: doc.version, uri, text: original, owner: 'Model', member: 'run', kind: 'method', canEditWithCopilot: true }),
      suggestWithCopilot: async () => proposed, editMember: async (_member, edit) => { edited.push(edit); } } });
  await receive({ command: 'ready' });
  await receive({ command: 'copilotPrompt', prompt: 'Add right', requestId: 1 });
  assert.deepEqual(sent.at(-1), { command: 'copilotResult', requestId: 1, before: original, text: replacement });
  assert.equal(edited.length, 0);
  await receive({ command: 'copilotApply', requestId: 2 });
  assert.equal(edited.length, 0);
  await receive({ command: 'copilotApply', requestId: 1 });
  assert.equal(edited[0].text, replacement);

  proposed = replacement.replace('right: Integer', 'right: String');
  await receive({ command: 'copilotPrompt', prompt: 'Change parameter type', requestId: 3 });
  assert.match(sent.at(-1).error, /signature/iu);
  await receive({ command: 'copilotApply', requestId: 3 });
  assert.equal(edited.length, 1);
  proposed = replacement;
  await receive({ command: 'copilotPrompt', prompt: 'Add right', requestId: 4 });
  doc.version++;
  await receive({ command: 'copilotApply', requestId: 4 });
  assert.match(sent.at(-1).error, /source changed/iu);
  assert.equal(edited.length, 1);
  await receive({ command: 'copilotPrompt', prompt: 'Add right', requestId: 5 });
  await receive({ command: 'copilotCancel' });
  await receive({ command: 'copilotApply', requestId: 5 });
  assert.equal(edited.length, 1);
  view.dispose();
});
