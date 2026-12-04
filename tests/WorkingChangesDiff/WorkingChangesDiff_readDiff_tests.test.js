'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { readDiff } = require('../../extension/src/working-changes-diff');
const { registerWorkingChangesView } = require('../../extension/src/working-changes-view');

test('Working diff reads the exact reviewed Git blob and saved disk bytes', async t => {
  const temp = fs.realpathSync(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(temp, '0.23.21-working-changes-diff-'));
  const root = path.join(fixture, 'checkout');
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(fixture)), temp);
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  const gitPath = process.platform === 'win32'
    ? execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/u)[0]
    : execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (...args) => execFileSync(gitPath, ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  const relativePath = 'schemas/Demo/types/Fish.jox';
  const file = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '<Class name="Fish"/>\n');
  git('init', '--quiet');
  git('-c', 'core.autocrlf=false', 'add', '--', relativePath);
  git('-c', 'user.name=Jade Test', '-c', 'user.email=jade-test@example.invalid', 'commit', '--quiet', '-m', 'Working fixture');
  const deployed = git('rev-parse', 'HEAD').trim();
  const saved = '<Class name="Fish"><transient/></Class>\n';
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(saved, 'utf16le')]));
  const folder = { uri: { fsPath: root, toString: () => root } };
  const expected = ['<Class name="Fish"/>\n', saved];
  assert.deepEqual(await readDiff(folder, root, deployed, relativePath, gitPath), expected);
  const checkoutAlias = path.join(fixture, 'checkout-alias');
  fs.symlinkSync(root, checkoutAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await readDiff(folder, checkoutAlias, deployed, relativePath, gitPath), expected);
  await assert.rejects(readDiff(folder, root, 'HEAD', relativePath, gitPath), /verified Git baseline/u);
  await assert.rejects(readDiff(folder, root, deployed, 'schemas/../private.jox', gitPath), /verified Git baseline/u);
  await assert.rejects(readDiff(folder, path.dirname(root), deployed, relativePath, gitPath), /open the checkout root/iu);
  const nested = path.dirname(file);
  await assert.rejects(readDiff({ uri: { fsPath: nested } }, nested, deployed, relativePath, gitPath), /selected project Git root changed/iu);

  const commands = new Map();
  let contents, data, gitActivations = 0, sides;
  const disposable = { dispose() {} };
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    Uri: { from: value => ({ ...value, toString: () => value.scheme + ':' + value.path }) },
    ProgressLocation: { Notification: 15 },
    window: { createTreeView: (_id, options) => { data = options.treeDataProvider; return { visible: false }; },
      withProgress: (_options, execute) => execute({}, {}), showInformationMessage: message => assert.fail(message) },
    workspace: { registerTextDocumentContentProvider: (_scheme, provider) => { contents = provider; return disposable; } },
    extensions: { getExtension: () => ({ activate: async () => { gitActivations++; return { getAPI: () => ({ git: { path: gitPath } }) }; } }) },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable; },
      executeCommand: async (name, ...args) => { assert.equal(name, 'vscode.diff'); sides = args.slice(0, 2); } }
  };
  registerWorkingChangesView(vscode, { subscriptions: [] }, {
    folders: () => [folder], project: () => ({ folder }), applyWorkingChanges: async () => ({ passed: false, report: {
      reason: 'savedCheckoutNotApplied', executionAttempted: false, canApplyWorkingChanges: true, workingIdentity: 'target',
      savedCheckoutIdentity: 'saved', blockingPaths: [relativePath], blockingPathCount: 1, omittedBlockingPathCount: 0,
      workingCommit: deployed, diffBaseCommit: deployed, checkoutRoot: root
    } })
  });
  await commands.get('jadeNative.checkWorkingChanges')();
  const action = data.getChildren().find(row => row.path === relativePath).action;
  await commands.get(action.command)(...action.arguments);
  assert.equal(gitActivations, 1);
  assert.deepEqual(sides.map(uri => contents.provideTextDocumentContent(uri)), expected);

  const addedPath = 'schemas/Demo/types/Added.jox';
  const added = '<Class name="Added"/>\n';
  fs.writeFileSync(path.join(root, ...addedPath.split('/')), added);
  assert.deepEqual(await readDiff(folder, root, deployed, addedPath, gitPath), ['', added]);

  fs.unlinkSync(file);
  assert.deepEqual(await readDiff(folder, root, deployed, relativePath, gitPath), ['<Class name="Fish"/>\n', '']);
  await assert.rejects(readDiff(folder, root, deployed, 'schemas/Demo/types/Neither.jox', gitPath), /no file in either/iu);

  const types = path.dirname(file);
  fs.unlinkSync(path.join(root, ...addedPath.split('/')));
  fs.rmdirSync(types);
  assert.deepEqual(await readDiff(folder, root, deployed, relativePath, gitPath), ['<Class name="Fish"/>\n', '']);
  const target = path.join(root, 'empty');
  fs.mkdirSync(target);
  fs.symlinkSync(target, types, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readDiff(folder, root, deployed, relativePath, gitPath), /saved path contains a link/iu);
});
