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

function mountedCopilot() {
  const ids = new Map(), received = new Map(), sent = [], waiters = [];
  let acknowledged = false;
  const document = {
    getElementById(id) {
      if (!ids.has(id)) ids.set(id, new Element());
      return ids.get(id);
    },
    createElement: () => new Element(),
    addEventListener() {}
  };
  class Element {
    children = [];
    dataset = {};
    attributes = new Map();
    handlers = new Map();
    classList = { add() {}, remove() {}, toggle() {} };
    style = { setProperty() {} };
    append(...children) { this.children.push(...children); }
    prepend(child) { this.children.unshift(child); }
    insertBefore(child) { this.append(child); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    addEventListener(name, handler) { this.handlers.set(name, handler); }
    querySelectorAll() { return this.children.flatMap(child =>
      child.attributes.get('role') === 'treeitem' ? [child] : child.querySelectorAll());
    }
    focus() { document.activeElement = this; }
    click() { return this.handlers.get('click')(); }
  }
  ui.mount(document, {
    getState: () => ({}), setState() {},
    postMessage: message => {
      if (message.command === 'copilotPrompt') assert.equal(acknowledged, true);
      sent.push(message);
    }
  }, {
    addEventListener: (name, handler) => received.set(name, handler),
    jadeMethodEditor: { mount: () => ({
      hasPending: () => !acknowledged,
      flush: () => acknowledged ? Promise.resolve() : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
      update(value) {
        if (value.version !== 2) return;
        acknowledged = true;
        for (const waiter of waiters.splice(0)) waiter.resolve();
      }
    }) }
  });
  const send = data => received.get('message')({ data });
  const items = ['run', 'wait'].map(id => ({ id, name: id, kind: 'method', editableSource: true }));
  send({ command: 'workspace', snapshot: { state: { selectedId: 'run' }, groups: [{ label: 'Methods', items }] } });
  const snapshot = { available: true, canEditWithCopilot: true, uri: 'file:///Model.jox', owner: 'Model', member: 'run', kind: 'method', version: 1 };
  send({ command: 'editorSnapshot', snapshot });
  const panel = ids.get('editor-region').children.find(child => child.attributes.get('aria-label') === 'Inline Copilot');
  const [prompt, , , actions] = panel.children;
  const [submit, apply, close] = actions.children;
  const open = () => ids.get('copilot-edit').click();
  open();
  prompt.value = 'Add a return value';
  return { panel, prompt, submit, apply, close, open, send,
    messages: () => sent.filter(message => message.command !== 'ready'),
    acknowledge: () => send({ command: 'editorSnapshot', snapshot: { ...snapshot, version: 2 } }),
    fail: () => { for (const waiter of waiters.splice(0)) waiter.reject(Error('Conflicting draft')); },
    switchMember: () => ids.get('member-tree').querySelectorAll().find(child => child.dataset.memberId === 'wait').click() };
}

test('staying on the method sends one Copilot prompt after the editor acknowledges it', async () => {
  const view = mountedCopilot();
  const pending = view.submit.click();
  await view.submit.click();
  assert.deepEqual(view.messages(), []);
  view.acknowledge();
  await pending;
  assert.deepEqual(view.messages(), [{ command: 'copilotPrompt', prompt: 'Add a return value', requestId: 1 }]);
  view.send({ command: 'copilotResult', requestId: 1, before: 'run();', text: 'run();\nreturn 1;' });
  assert.equal(view.apply.hidden, false);
  view.apply.click();
  assert.deepEqual(view.messages().at(-1), { command: 'copilotApply', requestId: 1 });
  view.send({ command: 'copilotApplied', requestId: 1 });
  assert.equal(view.panel.hidden, true);
});

test('closing the pane before acknowledgment drops the prompt and ignores late results', async () => {
  const view = mountedCopilot();
  const pending = view.submit.click();
  view.close.click();
  view.acknowledge();
  await pending;
  view.send({ command: 'copilotResult', requestId: 1, before: 'run();', text: 'run();\nreturn 1;' });
  assert.equal(view.panel.hidden, true);
  assert.deepEqual(view.messages(), [{ command: 'copilotCancel' }]);
});

test('switching methods cancels the queued prompt immediately and waits for the draft acknowledgment', async () => {
  const view = mountedCopilot();
  const pending = view.submit.click();
  const switching = view.switchMember();
  const closedWhileWaiting = view.panel.hidden;
  view.open();
  const reopenedWhileWaiting = !view.panel.hidden;
  const beforeAck = view.messages();
  view.acknowledge();
  await Promise.all([pending, switching]);
  assert.equal(closedWhileWaiting, true);
  assert.equal(reopenedWhileWaiting, false);
  assert.deepEqual(beforeAck, [{ command: 'copilotCancel' }]);
  assert.deepEqual(view.messages(), [{ command: 'copilotCancel' }, { command: 'select', id: 'wait' }]);
});

test('a failed selection flush leaves the current method available for a new Copilot request', async () => {
  const view = mountedCopilot();
  const pending = view.submit.click();
  const switching = view.switchMember();
  view.fail();
  await Promise.all([pending, switching]);
  assert.deepEqual(view.messages(), [{ command: 'copilotCancel' }]);
  view.open();
  assert.equal(view.panel.hidden, false);
  view.prompt.value = 'Retry the current method';
  const retry = view.submit.click();
  view.acknowledge();
  await retry;
  assert.deepEqual(view.messages().at(-1), { command: 'copilotPrompt', prompt: 'Retry the current method', requestId: 2 });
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
