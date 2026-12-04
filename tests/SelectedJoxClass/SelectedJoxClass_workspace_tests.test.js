'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerNativeClassWorkspaces } = require('../../extension/src/native-class-workspaces');
const { version } = require('../../extension/package.json');

test('opens a selected Working class on its raw saved file with members and source navigation', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `${version}-selected-jox-view-`)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'schemas', 'Ledger', 'types', 'Widget.jox');
  const text = '<Class name="Widget"><PrimAttribute name="count"/><JadeMethod name="run"><source>run();</source></JadeMethod><Constant name="Example"><source>23</source></Constant></Class>';
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, text);
  const file = file => ({ scheme: 'file', fsPath: file, toString: () => pathToFileURL(file).href });
  const folder = { uri: file(root), name: 'test-project' };
  const project = { folder, provider: { config: {}, root, binding() { assert.fail('Selected Working source prepared the native catalogue'); } } };
  const saves = [];
  const doc = (filename, text) => ({ uri: file(filename), text, version: 1, isDirty: false, getText() { return this.text; }, positionAt: offset => offset,
    async save() { saves.push(this.uri); await fs.writeFile(this.uri.fsPath, this.text); this.isDirty = false; return true; } });
  const document = doc(filename, text), documents = new Map([[filename, document]]);
  const replies = [], calls = [], watchers = new Map();
  let provider, dispatch, shown, saved;
  const copilot = [];
  const panel = { active: true, reveal() {}, webview: { asWebviewUri: value => value, postMessage: value => (replies.push(value), true),
    onDidReceiveMessage: message => (dispatch = message, { dispose() {} }) }, onDidDispose() { return {dispose() {}}; } };
  const vscode = {
    Uri: { file, joinPath: (uri, ...segments) => file(path.join(uri.fsPath, ...segments)) },
    workspace: { getWorkspaceFolder: () => folder, openTextDocument: async uri => documents.get(uri.fsPath),
      applyEdit: async ({ uri, range, text }) => {
        const target = documents.get(uri.fsPath);
        target.text = target.text.slice(0, range.start) + text + target.text.slice(range.end);
        target.version++; target.isDirty = true; return true;
      },
      onDidSaveTextDocument(fn) { saved=fn; return {dispose() {}}; },
      createFileSystemWatcher({base, pattern}) {
        const file=path.join(base,pattern), events={};
        watchers.set(file,events);
        return { onDidChange:fn=>{events.change=fn;}, onDidCreate:fn=>{events.create=fn;}, onDidDelete:fn=>{events.delete=fn;},
          dispose:()=>watchers.delete(file) };
      },
    },
    commands: { executeCommand: async (...args) => { calls.push(args); if (args[0] === 'vscode.openWith') await provider.resolveCustomTextEditor(documents.get(args[1].fsPath), panel); } },
    window: { registerCustomEditorProvider(_type, adapter) { provider = adapter; return { dispose() {} }; },
      showTextDocument(document, options) { shown = { ...options, document }; return shown; } },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this,{base,pattern}); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    EndOfLine: { CRLF: 2 },
    WorkspaceEdit: class { replace(uri, range, text) { Object.assign(this, { uri, range, text }); } },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    ViewColumn: { Beside: 2 },
  };
  const state = new Map();
  const context = { subscriptions: [], extensionUri: folder.uri,
    workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } };
  const workspace = { project: () => project, recover() { assert.fail('Selected JOX called native recovery'); } };
  const classWorkspaces = registerNativeClassWorkspaces(vscode, context, workspace, {
    suggestWithCopilot: async request => {
      copilot.push(request);
      if (request.prompt === 'Prepare a parent suggestion before switching') return 'run(); // Stale Copilot';
      return 'run(); // Copilot';
    },
  });
  const opened = await classWorkspaces.openWorkingClass(project, { schema: 'Ledger', name: 'Widget' });
  assert.equal(opened.uri, file(filename).toString());
  assert.equal(calls[0][1].fsPath, filename);
  await dispatch({ command: 'ready' });
  const snapshot = replies.find(reply => reply.command === 'workspace').snapshot;
  assert.deepEqual(snapshot.groups.map(group => group.label), ['Properties', 'Methods', 'Constants']);
  const method = snapshot.groups[1].items[0];
  assert.equal(method.editableSource, true);
  await dispatch({ command: 'select', id: method.id });
  assert.equal(shown, undefined, 'Selecting a member opened a separate editor');
  const preview = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  assert.equal(preview.text, 'run();');
  assert.equal(preview.readOnly, false);
  assert.equal(preview.canEditWithCopilot, true);
  assert.equal(copilot.length, 0);
  await dispatch({ command: 'copilotPrompt', requestId: 1, prompt: 'Add a comment' });
  assert.equal(copilot[0].text, 'run();');
  assert.equal(document.getText(), text, 'Unapproved Copilot suggestion changed source');
  assert.equal(replies.at(-1).text, 'run(); // Copilot');
  await dispatch({ command: 'editorEdit', edit: { ...preview, start: 6, end: 6, text: ' // <&>' } });
  assert.match(document.text, /run\(\); \/\/ &lt;&amp;&gt;/);
  assert.match(document.text, /<Constant name="Example"><source>23<\/source>/);
  await dispatch({ command: 'copilotApply', requestId: 1 });
  assert.match(replies.at(-1).error, /changed/);
  await dispatch({ command: 'copilotPrompt', requestId: 2, prompt: 'Rewrite that comment' });
  await dispatch({ command: 'copilotApply', requestId: 2 });
  assert.match(document.text, /run\(\); \/\/ Copilot/);
  document.text = text;
  document.version++;
  document.isDirty = false;
  vscode.window.activeTextEditor = {document, viewColumn:3};
  vscode.window.visibleTextEditors = [vscode.window.activeTextEditor];
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown.viewColumn, 3);
  assert.equal(shown.selection.start, text.indexOf('run();'));
  delete vscode.window.activeTextEditor;
  delete vscode.window.visibleTextEditors;
  assert.equal(classWorkspaces.activeDocument(), document);

  const child = path.join(root, 'schemas', 'Ledger', 'types', 'App.jox');
  const shell = '<Class name="App"><superclass name="Widget"/></Class>';
  await fs.writeFile(child, shell);
  documents.set(child, doc(child, shell));
  const classes = [
    {schema:'Ledger', name:'App', oid:'1.1', superclassOid:'1.2', system:false},
    {schema:'Ledger', name:'Widget', oid:'1.2', superclassOid:'2.1', system:false},
    {schema:'RootSchema', name:'Object', oid:'2.1', superclassOid:null, system:true},
  ];
  const object = classes[2], hierarchyCalls = [];
  const nativeRows = ['run', 'systemMethod', 'hiddenNative'].map((name, i) => ({
    oid:'3.' + (i+1), kind:'method', name, access:'public', subAccess: i===2 ? 'subschemaHidden' : 'public',
    ownerOid:object.oid, ownerSchema:object.schema, ownerName:object.name, system:true,
  }));
  const loadHierarchy = async ({ownerOid = '1.1', offset = 0, limit = 100} = {}) => {
    hierarchyCalls.push(ownerOid);
    const rows = ownerOid === object.oid ? nativeRows : [];
    return {hierarchyVersion:1, readOnly:true, connectionEpoch:'epoch', snapshotId:'snapshot', classes,
      members:{ownerOid, offset, limit, total:rows.length, nextOffset:null, rows}};
  };
  const target = { schema: 'Ledger', name: 'App' };
  const tree = await classWorkspaces.browseWorkingClassMembers(project, target, { loadHierarchy, includeInherited:false, limit:1 });
  assert.deepEqual(tree.items, []);
  await classWorkspaces.openWorkingClass(project, target, { loadHierarchy });
  assert.deepEqual(hierarchyCalls, []);
  await dispatch({ command: 'ready' });
  assert.deepEqual(hierarchyCalls, ['1.1','2.1']);
  const inherited = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(inherited.state.includeInherited, true);
  assert.deepEqual(inherited.groups.map(group => group.label), ['Properties', 'Methods', 'Constants']);
  assert.deepEqual(inherited.overview.ancestry.map(({schema,name}) => schema+'::'+name),
    ['Ledger::Widget','RootSchema::Object']);
  assert.deepEqual(inherited.groups[1].items.map(member => member.name), ['run', 'systemMethod']);
  const databaseMethod = inherited.groups[1].items[1];
  assert.equal(databaseMethod.workingOnly, true);
  assert.equal(databaseMethod.file, undefined);
  await dispatch({ command: 'select', id: databaseMethod.id });
  const declaration = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  assert.equal(declaration.readOnly, true);
  assert.equal(declaration.canOpenDeclaring, undefined);
  assert.equal(declaration.canEditWithCopilot, undefined);
  assert.match(declaration.reason, /Working database/);
  await dispatch({ command: 'copilotPrompt', requestId: 3, prompt: 'This source is not editable' });
  assert.equal(copilot.length, 2);
  await dispatch({ command: 'editorEdit', edit: { ...declaration, uri: file(child).toString(), start: 0, end: 0, text: 'invalid' } });
  assert.ok(replies.some(reply => reply.command === 'editorRejected' && /read-only/.test(reply.message)));
  await dispatch({ command: 'editorSave', uri: file(child).toString() });
  assert.deepEqual(saves, []);
  const inheritedMethod = inherited.groups[1].items[0];
  assert.equal(inheritedMethod.declaringClass, 'Widget');
  assert.equal(inheritedMethod.inherited, true);
  shown = undefined;
  const open = vscode.workspace.openTextDocument;
  let started, release;
  const requested = new Promise(resolve => { started = resolve; });
  vscode.workspace.openTextDocument = async uri => {
    if (uri.fsPath === filename) { started(); await new Promise(resolve => { release = resolve; }); }
    return open(uri);
  };
  const late = dispatch({ command: 'select', id: inheritedMethod.id });
  await requested;
  await dispatch({ command: 'select', id: databaseMethod.id });
  release();
  await late;
  assert.equal(replies.findLast(reply => reply.command === 'editorSnapshot').snapshot.member, databaseMethod.name);
  vscode.workspace.openTextDocument = open;
  await dispatch({ command: 'select', id: inheritedMethod.id });
  assert.equal(shown, undefined);
  const inheritedPreview = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  assert.equal(inheritedPreview.readOnly, false);
  assert.equal(inheritedPreview.uri, file(filename).toString());
  assert.equal(inheritedPreview.canEditWithCopilot, true);
  await dispatch({ command: 'copilotPrompt', requestId: 4, prompt: 'Edit the declaring file' });
  assert.equal(copilot.length, 3);
  await dispatch({ command: 'editorEdit', edit: { ...inheritedPreview, uri: file(child).toString(), start: 6, end: 6, text: ' invalid' } });
  assert.equal(document.getText(), text);
  await dispatch({ command: 'editorEdit', edit: { ...inheritedPreview, start: 6, end: 6, text: ' // applied to parent' } });
  assert.match(document.getText(), /applied to parent/);
  await dispatch({ command: 'copilotApply', requestId: 4 });
  assert.match(replies.at(-1).error, /changed/);
  await dispatch({ command: 'copilotPrompt', requestId: 5, prompt: 'Apply to the same declaring file' });
  assert.match(copilot.at(-1).text, /applied to parent/);
  await dispatch({ command: 'copilotApply', requestId: 5 });
  assert.match(document.getText(), /\/\/ Copilot/);
  assert.match(replies.findLast(reply => reply.command === 'editorSnapshot').snapshot.text, /\/\/ Copilot/);
  const appliedParent = document.getText();
  await dispatch({ command: 'copilotPrompt', requestId: 6, prompt: 'Prepare a parent suggestion before switching' });
  assert.equal(replies.at(-1).text, 'run(); // Stale Copilot', replies.at(-1).error);
  await dispatch({ command: 'select', id: databaseMethod.id });
  await dispatch({ command: 'copilotApply', requestId: 6 });
  assert.equal(document.getText(), appliedParent);
  await dispatch({ command: 'select', id: inheritedMethod.id });
  await dispatch({ command: 'editorSave', uri: inheritedPreview.uri });
  assert.deepEqual(saves.map(uri => uri.fsPath), [filename]);
  assert.match(await fs.readFile(filename, 'utf8'), /\/\/ Copilot/);
  assert.equal(await fs.readFile(child, 'utf8'), shell);
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown.document, document);
  assert.equal(shown.selection.start, text.indexOf('run();'));

  assert.ok(watchers.has(filename));
  const savedParent = text.replace('run();', 'run(); // saved parent changed');
  await fs.writeFile(filename, savedParent);
  const edit = doc(filename, savedParent);
  documents.set(filename, edit);
  await saved(edit);
  const updated = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  assert.match(updated.text, /saved parent changed/);
  assert.deepEqual(hierarchyCalls, ['1.1','2.1']);

  const mixed = text.replace('<PrimAttribute', '\r\n  <PrimAttribute')
    .replace('<JadeMethod', '\n  <JadeMethod').replace('</Class>', '\r\n</Class>');
  await fs.writeFile(filename, mixed);
  for (const eol of ['\n', '\r\n']) {
    const normalized = doc(filename, mixed.replace(/\r\n|\n/g, eol));
    documents.set(filename, normalized);
    shown = undefined;
    await dispatch({ command: 'openOriginal' });
    assert.equal(shown?.document, normalized);
    assert.equal(shown.selection.start.line, 2);
    assert.equal(shown.selection.start.character, '  <JadeMethod name="run"><source>'.length);
    assert.equal(shown.selection.end.line, 2);
    assert.equal(shown.selection.end.character, '  <JadeMethod name="run"><source>run();'.length);
  }

  const altered = doc(filename, mixed.replace('run();', 'rún();'));
  documents.set(filename, altered);
  shown = undefined;
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown, undefined);
  assert.match(replies.at(-1).message, /decoded the saved JOX differently/);
  altered.isDirty = true;
  await dispatch({ command: 'openOriginal' });
  assert.equal(shown.document, altered);
  assert.equal(shown.selection.start, altered.text.indexOf('rún();'));
  await dispatch({ command: 'filter', kind: 'property', includeInherited: false });
  const localOnly = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(localOnly.total, 0);
  assert.equal(localOnly.emptyTitle, 'No members declared in this saved class');
  await dispatch({ command: 'filter', kind: 'property', includeInherited: true });
  await dispatch({ command: 'search', query: 'unmatched' });
  const filtered = replies.findLast(reply => reply.command === 'workspace').snapshot;
  assert.equal(filtered.total, 0);
  assert.equal(filtered.emptyTitle, 'No members match these filters');

  const localChild = documents.get(child);
  localChild.text = shell.replace('</Class>', '<JadeMethod name="own"><source>own();</source></JadeMethod></Class>');
  localChild.version++;
  await fs.writeFile(child, localChild.text);
  await saved(localChild);
  await dispatch({ command: 'search', query: '' });
  await dispatch({ command: 'filter', kind: 'all', includeInherited: true });
  altered.version = localChild.version;
  const localMethod = replies.findLast(reply => reply.command === 'workspace').snapshot.groups
    .flatMap(group => group.items).find(member => member.name === 'own');
  await dispatch({ command: 'select', id: inheritedMethod.id });
  const prior = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  await dispatch({ command: 'select', id: localMethod.id });
  const childPreview = replies.findLast(reply => reply.command === 'editorSnapshot').snapshot;
  assert.equal(childPreview.version, prior.version);
  assert.equal(childPreview.uri, file(child).toString());
  await dispatch({ command: 'editorSave', uri: prior.uri });
  assert.deepEqual(saves.map(uri => uri.fsPath), [filename]);
  await dispatch({ command: 'editorEdit', edit: { ...childPreview, start: 6, end: 6, text: ' // child source' } });
  await dispatch({ command: 'editorSave', uri: childPreview.uri });
  assert.deepEqual(saves.map(uri => uri.fsPath), [filename, child]);
  assert.match(await fs.readFile(child, 'utf8'), /child source/);
  assert.doesNotMatch(await fs.readFile(filename, 'utf8'), /child source/);

  const aliasTarget = {schema:'ConsumerSchema',name:'CardPaymentConsumerTests'};
  const actual = path.join(root, 'schemas', 'PaymentsSchema', 'types', aliasTarget.name + '.jox');
  const aliasText = '<Class name="CardPaymentConsumerTests"><JadeMethod name="testPayment"><source>testPayment();</source></JadeMethod></Class>';
  await fs.mkdir(path.dirname(actual), {recursive:true});
  await fs.writeFile(actual, aliasText);
  const declaringDocument = doc(actual, aliasText);
  documents.set(actual, declaringDocument);
  const aliasCalls = [];
  const aliasQuery = async ({offset,limit,ownerOid='7.1'}) => {
    aliasCalls.push(ownerOid);
    return {hierarchyVersion:1,readOnly:true,connectionEpoch:'epoch-alias',snapshotId:'snapshot-alias',
      classes:[{...aliasTarget,oid:'7.1',system:false,superclassOid:null,
        declaringOid:'8.1',declaringSchema:'PaymentsSchema',declaringName:aliasTarget.name}],
      members:{ownerOid,offset,limit,total:0,nextOffset:null,rows:[]}};
  };
  const aliasTree = await classWorkspaces.browseWorkingClassMembers(project, aliasTarget,
    {loadHierarchy:aliasQuery,includeInherited:false});
  assert.deepEqual(aliasCalls,['7.1']);
  assert.equal(aliasTree.items[0].schema,'PaymentsSchema');
  const aliasOpened = await classWorkspaces.openWorkingClass(project, aliasTarget,
    {loadHierarchy:aliasQuery});
  assert.equal(aliasOpened.uri,file(actual).toString());
  await dispatch({command:'ready'});
  const aliasView = replies.findLast(reply=>reply.command==='workspace').snapshot;
  assert.equal(aliasView.identity.qualifiedName,'ConsumerSchema::CardPaymentConsumerTests');
  const aliasedMethod = aliasView.groups[0].items[0];
  assert.equal(aliasedMethod.editableSource,true);
  await dispatch({command:'select',id:aliasedMethod.id});
  assert.equal(replies.findLast(reply=>reply.command==='editorSnapshot').snapshot.readOnly,false);
  await dispatch({command:'openOriginal'});
  assert.equal(shown.document,declaringDocument);
  assert.equal(shown.selection.start,aliasText.indexOf('testPayment();'));
  assert.ok(watchers.has(actual));
  await dispatch({command:'copilotPrompt',requestId:7,prompt:'Update the declaration'});
  assert.equal(copilot.at(-1).text,'testPayment();');
  assert.deepEqual(aliasCalls,['7.1']);

  const instances = [];
  const restored = registerNativeClassWorkspaces(vscode, { ...context, subscriptions: [] }, workspace,
    { instances: selection => instances.push(selection) });
  await restored.provider.resolveCustomTextEditor(declaringDocument, panel);
  await dispatch({command:'ready'});
  assert.equal(replies.findLast(reply => reply.command === 'workspace').snapshot.identity.qualifiedName,
    'ConsumerSchema::CardPaymentConsumerTests');
  await dispatch({command:'instances'});
  assert.deepEqual(instances.pop(), { schema:'ConsumerSchema', className:'CardPaymentConsumerTests', projectRoot:root });
  await restored.provider.resolveCustomTextEditor(document, panel);
  await dispatch({command:'ready'});
  assert.equal(replies.findLast(reply => reply.command === 'workspace').snapshot.identity.qualifiedName, 'Ledger::Widget');
  await dispatch({command:'instances'});
  assert.deepEqual(instances.pop(), { schema:'Ledger', className:'Widget', projectRoot:root });

  const otherFolder = { uri:file(path.join(root,'another-workspace')), name:'another-workspace' };
  const otherProject = { ...project, folder:otherFolder };
  vscode.workspace.getWorkspaceFolder = () => otherFolder;
  const other = registerNativeClassWorkspaces(vscode, { ...context, subscriptions: [] }, { project: () => otherProject });
  await other.provider.resolveCustomTextEditor(declaringDocument, panel);
  await dispatch({command:'ready'});
  assert.equal(replies.findLast(reply => reply.command === 'workspace').snapshot.identity.qualifiedName,
    'PaymentsSchema::CardPaymentConsumerTests');
  vscode.workspace.getWorkspaceFolder = () => folder;

  await fs.unlink(actual);
  await assert.rejects(classWorkspaces.browseWorkingClassMembers(project, aliasTarget,
    {loadHierarchy:aliasQuery,includeInherited:false}), error => {
    assert.equal(error.code,'JADE_SELECTED_SAVED_CLASS_MISSING');
    assert.match(error.message,/ConsumerSchema\/types\/CardPaymentConsumerTests.jox/);
    assert.match(error.message,/PaymentsSchema\/types\/CardPaymentConsumerTests.jox/);
    return true;
  });
  const local = path.join(root, 'schemas', 'ConsumerSchema', 'types', aliasTarget.name + '.jox');
  await fs.mkdir(path.dirname(local), {recursive:true});
  await fs.writeFile(local, aliasText.replace('testPayment','localPayment'));
  const localTree = await classWorkspaces.browseWorkingClassMembers(project, aliasTarget,
    {loadHierarchy:aliasQuery,includeInherited:false});
  assert.deepEqual(localTree.items.map(member=>member.name),['localPayment']);
  assert.deepEqual(aliasCalls,['7.1']);


});
