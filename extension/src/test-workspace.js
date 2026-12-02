'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createSavedClassCache, loadSelectedJoxClass, parseClass } = require('./selected-jox-class');

const scheme = 'jade-test';
const viewType = 'jade.testWorkspace';
const statuses = { queued: 'Queued', running: 'Running', passed: 'Passed', failed: 'Failed',
  skipped: 'Skipped', cancelled: 'Cancelled', errored: 'Error' };
const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

async function readSavedSource(vscode, { project, entity }, cache) {
  const { schema, class: name } = entity.testIdentity;
  const identity = { schema, name };
  const snapshot = await loadSelectedJoxClass(project.folder.uri.fsPath, project.provider.config, identity, cache);
  const matching = snapshot.members.filter(value => entity.savedTest ? value.id === entity.id :
    value.name === entity.testIdentity.method && (value.kind === 'method' || value.kind === 'typeMethod'));
  if (matching.length !== 1) throw Error('This test method could not be identified in the saved JOX class.');
  const [member] = matching;
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(snapshot.file));
  const source = document.getText();
  let selected = member;
  if (source !== snapshot.text) {
    try { selected = parseClass(source, snapshot.file, identity, snapshot.directory).members.find(value => value.id === member.id); }
    catch { selected = undefined; }
  }
  const selection = selected && new vscode.Range(document.positionAt(selected.sourceStart ?? selected.start),
    document.positionAt(selected.sourceEnd ?? selected.end));
  return { document, selection, text: member.text };
}

async function readSource(vscode, current, cache) {
  const { project, entity } = current;
  if (entity.savedTest) return readSavedSource(vscode, current, cache);
  const uri = await project.files.open(entity.id);
  const document = await vscode.workspace.openTextDocument(uri);
  const range = project.files.binding(uri).projection.selectionRange;
  const selection = range && new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
  return { document, selection, text: document.getText() };
}

function testHtml(webview, title, owner, stylesheet, sourceScript) {
  const nonce = randomUUID();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
${stylesheet ? '<link rel="stylesheet" href="' + escape(stylesheet) + '">' : ''}</head>
<body><main class="workspace">
  <header class="identity"><div class="identity-title">
    <div class="eyebrow">Test Workspace</div><h1>${escape(title)}</h1><p>${escape(owner)}</p>
  </div></header>
  <nav class="toolbar" aria-label="Test actions">
    <button type="button" class="primary" id="run">Run Test</button>
    <button type="button" id="original" class="compact-visible">Open Original Source ↗</button>
  </nav>
  <section id="canvas" aria-label="Selected test">
    <section class="detail-header"><div>
      <h2 id="result" role="status">Not run</h2><p id="result-message"></p><p id="action-error" role="alert"></p>
    </div></section>
    <section aria-label="Test source"><h2>Source</h2><p id="source-error" role="status">Loading saved source…</p>
      <pre id="member-detail" tabindex="0" aria-label="Jade test method source" hidden></pre>
    </section>
  </section>
</main>${sourceScript ? '<script nonce="' + nonce + '" src="' + escape(sourceScript) + '"></script>' : ''}<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
const run = byId('run');
const original = byId('original');
function send(command) {
  byId('action-error').textContent = '';
  vscode.postMessage({ command });
}
run.addEventListener('click', () => send('run'));
original.addEventListener('click', () => send('original'));
window.addEventListener('message', ({ data }) => {
  if (data.result) {
    byId('result').textContent = data.result.label;
    byId('result-message').textContent = data.result.message || '';
    run.disabled = data.result.busy;
  }
  if (data.source !== undefined || data.sourceError) {
    const preview = byId('member-detail');
    preview.hidden = data.source === undefined;
    if (data.source !== undefined && window.jadeMethodEditor?.highlightSource)
      window.jadeMethodEditor.highlightSource(preview, data.source);
    else preview.textContent = data.source || '';
    byId('source-error').textContent = data.sourceError || '';
  }
  if (data.error) byId('action-error').textContent = data.error;
  if (data.unavailable) { run.disabled = true; original.disabled = true; }
});
send('ready');
</script></body></html>`;
}

function registerTestWorkspace(vscode, context, { findItem, restoreItem, details, run }) {
  const results = new Map(), views = new Map(), cache = createSavedClassCache();
  const uri = (id, method) => vscode.Uri.from({ scheme, path: '/' + method + '.jade-test', query: id });
  const readId = resource => resource.scheme === scheme && resource.query;
  const changes = new vscode.EventEmitter();
  const denied = () => { throw vscode.FileSystemError.NoPermissions('Test Workspace is read-only.'); };
  const stat = resource => {
    if (!readId(resource)) throw vscode.FileSystemError.FileNotFound(resource);
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 0 };
  };
  const fs = { onDidChangeFile: changes.event, watch: () => ({ dispose() {} }), stat,
    readFile: resource => { stat(resource); return new Uint8Array(); },
    readDirectory: () => [], createDirectory: denied, writeFile: denied, delete: denied, rename: denied };
  const provider = {
    openCustomDocument(resource) { stat(resource); return { uri: resource, dispose() {} }; },
    async resolveCustomEditor(document, panel) {
      const id = readId(document.uri);
      const item = await restoreItem(id);
      const value = item && details(item);
      const method = value?.entity.testIdentity.method || path.posix.basename(document.uri.path || '', '.jade-test');
      const owner = value ? value.entity.testIdentity.schema + '::' + value.entity.testIdentity.class : '';
      const media = context.extensionUri && vscode.Uri.joinPath(context.extensionUri, 'media');
      if (media) panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
      const asset = name => media && panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
      panel.title = method || 'Test Workspace';
      const post = data => { void Promise.resolve(panel.webview.postMessage(data)).catch(() => {}); };
      const sendResult = () => {
        const { status, message } = results.get(id) || {};
        post({ result: { status, message, label: statuses[status] || 'Not run', busy: status === 'queued' || status === 'running' } });
      };
      views.set(id, sendResult);
      const subscription = panel.webview.onDidReceiveMessage(async message => {
        const selected = findItem(id), current = selected && details(selected);
        if (!current) {
          post({ sourceError: 'Refresh Jade tests and reopen this Test Workspace.', unavailable: true });
          return;
        }
        try {
          if (message?.command === 'ready') {
            sendResult();
            try { post({ source: (await readSource(vscode, current, cache)).text }); }
            catch (error) { post({ sourceError: error.message }); }
          } else if (message?.command === 'run') {
            await run(selected);
          } else if (message?.command === 'original') {
            let source;
            try { source = await readSavedSource(vscode, current, cache); }
            catch (error) {
              const file = current.entity.file;
              if (file && path.isAbsolute(file)) source = { document: await vscode.workspace.openTextDocument(vscode.Uri.file(file)) };
              else if (!current.entity.savedTest) source = await readSource(vscode, current, cache);
              else throw error;
            }
            await vscode.window.showTextDocument(source.document, {
              viewColumn: vscode.ViewColumn.Beside, preview: false, selection: source.selection
            });
          }
        } catch (error) { post({ error: error.message }); }
      });
      panel.onDidDispose(() => {
        subscription.dispose();
        if (views.get(id) === sendResult) views.delete(id);
      });
      panel.webview.html = testHtml(panel.webview, method || 'Test Workspace', owner,
        asset('class-workspace.css'), asset('method-editor.js'));
    }
  };
  context.subscriptions.push(changes,
    vscode.workspace.registerFileSystemProvider(scheme, fs, { isReadonly: true }),
    vscode.window.registerCustomEditorProvider(viewType, provider, { supportsMultipleEditorsPerDocument: false }),
    vscode.commands.registerCommand('jadeNative.openTestWorkspace', item => {
      const resource = findItem(item?.id)?.uri;
      if (resource) return vscode.commands.executeCommand('vscode.openWith', resource, viewType, { preview: false });
    }));
  return {
    uri,
    update(item, { status, message }) {
      if (!findItem(item.id)) return;
      results.set(item.id, { status, message: typeof message === 'string' ? message.slice(0, 4096) : undefined });
      views.get(item.id)?.();
    },
    prune() {
      for (const id of results.keys()) if (!findItem(id)) results.delete(id);
    }
  };
}

module.exports = { registerTestWorkspace };
