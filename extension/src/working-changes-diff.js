'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { displayPath } = require('./working-changes-review');
const { decodeSourceBytes } = require('./source-file-text');

const git = promisify(execFile);
const scheme = 'jade-working-diff';
const maxBytes = 1024 * 1024;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const exactCommit = value => typeof value === 'string' && /^[a-f\d]{40}$/u.test(value);

async function readDiff(folder, checkoutRoot, commit, relativePath, gitPath) {
  if (!path.isAbsolute(checkoutRoot || '') || !path.isAbsolute(gitPath || '') ||
      !exactCommit(commit) || !displayPath(relativePath) || !/\.jox$/iu.test(relativePath))
    throw Error('No verified Git baseline is available for this path.');
  const root = await fs.realpath(folder.uri.fsPath);
  if (!samePath(root, path.resolve(checkoutRoot))) throw Error('Open the checkout root to compare this path.');
  const file = path.join(root, ...relativePath.split('/'));
  if (!samePath(await fs.realpath(file), file)) throw Error('This saved path is a link.');
  const run = async args => (await git(gitPath, ['-C', root, ...args], { encoding: 'buffer', maxBuffer: maxBytes, timeout: 10000, windowsHide: true })).stdout;
  if (!samePath(await fs.realpath((await run(['rev-parse', '--show-toplevel'])).toString().trim()), root))
    throw Error('The selected project Git root changed.');
  const tree = (await run(['ls-tree', '-z', commit, '--', ':(literal)' + relativePath])).toString();
  const blob = /^100(?:644|755) blob ([a-f\d]{40})\t/u.exec(tree)?.[1];
  if (!blob) throw Error('This path has no regular file in the deployed Git revision.');
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Error('This saved file is too large to compare.');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await handle.stat();
    if (bytesRead !== stat.size || stat.mtimeMs !== after.mtimeMs || stat.size !== after.size)
      throw Error('The saved file changed during comparison. Retry the diff.');
    return [decodeSourceBytes(await run(['cat-file', 'blob', blob])), decodeSourceBytes(bytes.subarray(0, bytesRead))];
  } finally { await handle.close(); }
}

function registerWorkingChangesDiff(vscode, context) {
  const texts = new Map();
  const registration = vscode.workspace.registerTextDocumentContentProvider?.(scheme, {
    provideTextDocumentContent: uri => texts.get(uri.toString())
  });
  if (registration) context.subscriptions.push(registration);
  const onClose = vscode.workspace.onDidCloseTextDocument?.(document => {
    if (document.uri.scheme === scheme) texts.delete(document.uri.toString());
  });
  if (onClose) context.subscriptions.push(onClose);
  return async (folder, snapshot, relativePath, isCurrent) => {
    if (!registration || !snapshot?.paths.includes(relativePath) || !isCurrent()) return;
    try {
      const gitApi = (await vscode.extensions.getExtension('vscode.git')?.activate())?.getAPI(1);
      const pair = await readDiff(folder, snapshot.checkoutRoot, snapshot.diffBaseCommit, relativePath, gitApi?.git.path);
      if (!isCurrent()) return;
      if (texts.size >= 16) throw Error('Close an existing Working diff before opening another.');
      const id = randomUUID();
      const sides = ['working', 'saved'].map((side, index) => {
        const uri = vscode.Uri.from({ scheme, path: '/' + id + '/' + side + '/' + relativePath });
        texts.set(uri.toString(), pair[index]);
        return uri;
      });
      try {
        await vscode.commands.executeCommand('vscode.diff', ...sides, path.posix.basename(relativePath) + ' · Working ↔ Saved checkout', { preview: true });
      } catch (error) {
        for (const uri of sides) texts.delete(uri.toString());
        throw error;
      }
    } catch {
      if (isCurrent()) void vscode.window.showInformationMessage('A Working diff is unavailable for this path. Check Saved Changes again if the checkout changed.');
    }
  };
}

module.exports = { exactCommit, readDiff, registerWorkingChangesDiff };
