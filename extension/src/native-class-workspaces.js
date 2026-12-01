'use strict';
const path = require('node:path');
const { createClassWorkspaces } = require('./class-workspace');
const { loadSelectedJoxClass } = require('./selected-jox-class');
const groupNames = { property: 'Properties', reference: 'References', method: 'Methods', typeMethod: 'Type methods', constant: 'Constants', key: 'Collection keys', base: 'Inheritance' };

function nativeMember(entity, owner = entity.qualifiedName?.type) {
  return { ...entity, nativeEntity: entity, owner, schema: entity.qualifiedName?.schema,
    kind: entity.flags?.typeMethod === true ? 'typeMethod' : entity.kind, detail: entity.signature || [entity.metadata?.type?.name, entity.metadata?.access].filter(Boolean).join(' · '),
    inherited: entity.flags?.inherited === true, system: entity.flags?.system === true };
}

function createNativeClassWorkspaceModel({ workspace } = {}) {
  return {
    async load(row, state = {}) {
      if (workspace && workspace.project(row.project.folder) !== row.project) throw Error('The class project changed. Reopen it from Object Explorer.');
      const binding = row.project.provider.binding();
      const page = await row.project.provider.query({ kind: 'member', parentId: row.entity.id,
        ...(state.kind && state.kind !== 'all' ? { memberKind: state.kind } : {}), search: state.query || '',
        includeInherited: state.includeInherited === true, offset: state.offset || 0, limit: 100 });
      const groups = new Map();
      const members = page.items.map(entity => nativeMember(entity));
      for (const member of members) {
        const label = groupNames[member.kind] || 'Other members';
        if (!groups.has(label)) groups.set(label, { label, items: [] });
        groups.get(label).items.push(member);
      }
      const schema = row.entity.qualifiedName?.schema;
      return { identity: { provider: binding.provider, projectId: binding.projectId, entityId: row.entity.id,
        name: row.entity.name, owner: row.entity.name, schema, superclass: row.entity.metadata?.baseClass?.name, qualifiedName: [schema, row.entity.name].filter(Boolean).join('::'),
        projectRoot: row.project.folder.uri.fsPath, projectName: row.project.folder.name, file: row.file },
        groups: [...groups.values()], total: page.total, offset: page.offset, hasMore: page.nextOffset !== null,
        selected: members.find(member => member.id === state.selectedId) || (row.selectedMember?.id === state.selectedId ? row.selectedMember : undefined),
        inheritedAvailable: page.inheritedAvailable === true, inheritedReason: page.inheritedReason || 'Inherited metadata has not been qualified by the native source provider.',
        overview: { source: row.file, superclass: row.entity.metadata?.baseClass?.name, superclassReason: 'Base class source navigation is not available here.', description: row.entity.signature || '', counts: [{ label: 'Members', count: page.total }] } };
    }
  };
}

function savedClassSnapshot(row, state) {
  const { snapshot } = row.saved;
  const query = (state.query || '').toLowerCase();
  const members = snapshot.members.filter(member => (!state.kind || state.kind === 'all' || state.kind === member.kind) &&
    (!query || member.name.toLowerCase().includes(query)));
  const groups = new Map(), counts = new Map();
  for (const member of snapshot.members) {
    const label = groupNames[member.kind];
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const offset = state.offset || 0;
  const display = ({ text, start, end, sourceStart, sourceEnd, ...member }) => ({ ...member,
    ...(member.kind === 'constant' ? { detail: text.slice(0, 512) } : {}), file: row.file });
  for (const member of members.slice(offset, offset + 100)) {
    const label = groupNames[member.kind];
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(display(member));
  }
  const selected = snapshot.members.find(member => member.id === state.selectedId);
  return { identity: { provider: row.provider, projectId: row.projectId, entityId: row.entityId,
    name: snapshot.name, owner: snapshot.name, schema: snapshot.schema, superclass: snapshot.superclass,
    qualifiedName: snapshot.schema + '::' + snapshot.name, projectRoot: row.project.folder.uri.fsPath, file: row.file },
    groups: [...groups].map(([label, items]) => ({ label, items })),
    selected: selected && display(selected), total: members.length, offset, hasMore: offset + 100 < members.length,
    inheritedAvailable: false, inheritedReason: 'This view lists members declared in the saved class file.',
    overview: { source: row.file, counts: [...counts].map(([label, count]) => ({ label, count })) } };
}

function registerNativeClassWorkspaces(vscode, context, workspace, options = {}) {
  const model = createNativeClassWorkspaceModel({ workspace }), pending = new Map(), views = new Map();
  const keyFor = row => JSON.stringify([row.project.provider.binding().projectId, row.entity.id]);
  const sourceUri = async (row, entityId) => row.project.files.open(entityId);
  const original = async (row, id) => workspace.open(row.project, id || row.entity.id, undefined, { viewColumn: vscode.ViewColumn.Beside });
  const loadSaved = (project, target) => loadSelectedJoxClass(project.provider.root, project.provider.config, target);
  const savedRow = (project, snapshot) => ({
    project, provider: 'saved-jox', projectId: project.folder.uri.toString(),
    entityId: JSON.stringify([snapshot.schema, snapshot.name]),
    entity: { name: snapshot.name, qualifiedName: { schema: snapshot.schema } },
    file: vscode.Uri.file(snapshot.file).toString(),
    saved: { target: { schema: snapshot.schema, name: snapshot.name }, snapshot },
  });
  const originalSaved = async (row, id) => {
    const snapshot = await loadSaved(row.project, row.saved.target);
    if (row.file !== vscode.Uri.file(snapshot.file).toString()) throw Error('The saved JOX source moved. Reopen the class from Object Explorer.');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(snapshot.file));
    const member = id ? snapshot.members.find(value => value.id === id) : snapshot;
    if (!member) throw Error('This member is no longer declared in the saved JOX file.');
    const exactText = document.getText() === snapshot.text;
    if (!exactText && !document.isDirty)
      throw Error('VS Code decoded the saved JOX differently. Open it with its source encoding.');
    const selection = exactText ? new vscode.Range(document.positionAt(member.sourceStart ?? member.start),
      document.positionAt(member.sourceEnd ?? member.end)) : undefined;
    return vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false, selection });
  };
  const shell = createClassWorkspaces(vscode, context, {
    load: (row, state) => row.saved ? savedClassSnapshot(row, state) : model.load(row, state),
    onOriginal: (row, id) => row.saved ? originalSaved(row, id) : original(row, id),
    onBack: row => options.back?.(row),
    onInstances: row => options.instances?.({ schema: row.entity.qualifiedName?.schema, className: row.entity.name, projectRoot: row.project.folder.uri.fsPath })
  });
  async function attachSaved(document, panel) {
    const uri = document.uri.toString();
    let row = pending.get(uri);
    if (!row) {
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      if (!folder) throw Error('Open the saved JOX class from its Working project in Object Explorer.');
      const project = workspace.project(folder);
      const file = document.uri.fsPath;
      const target = { schema: path.basename(path.dirname(path.dirname(file))), name: path.basename(file, '.jox') };
      row = savedRow(project, await loadSaved(project, target));
    }
    if (row.file !== uri || workspace.project(row.project.folder) !== row.project)
      throw Error('The selected saved JOX does not match this Working project.');
    pending.delete(uri);
    const sourceAction = async (command, methods) => {
      const target = row.saved.target;
      const selected = await workspace.findClass(target.name, target.schema, row.project.provider.root);
      if (!selected) throw Error('The saved JOX class could not be resolved by the native source provider.');
      return vscode.commands.executeCommand(command, selected, methods);
    };
    const view = shell.attach({ document, panel, row, services: {
      currentDocument: () => document,
      async openMember(member) {
        const selected = row.saved.snapshot.members.find(value => value.id === member.id);
        if (!selected) return;
        return { available: true, readOnly: true, owner: selected.owner, member: selected.name, kind: selected.kind,
          text: selected.text.slice(0, 65536), reason: 'Saved JOX preview. Open Original Source to edit the file.',
          uri, version: document.version, dirty: document.isDirty };
      },
      save: () => document.save(),
      build: () => sourceAction('jadeNative.compileClass'),
      runTests: () => sourceAction('jadeNative.runLocalTests'),
      publish: () => vscode.commands.executeCommand('jadeNative.publishClass', document.uri),
    } });
    views.set(uri, { panel, view, row, currentDocument: () => document });
    let revision = 0, disposed = false;
    const reload = async () => {
      const current = ++revision;
      try {
        const snapshot = await loadSaved(row.project, row.saved.target);
        if (disposed || current !== revision) return;
        if (uri !== vscode.Uri.file(snapshot.file).toString()) throw Error('The saved JOX source moved.');
        row.saved.snapshot = snapshot;
        await view.refresh();
      } catch (error) {
        if (!disposed && current === revision) workspace.reportError?.(error);
      }
    };
    const watcher = vscode.workspace.createFileSystemWatcher && vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(path.dirname(document.uri.fsPath), path.basename(document.uri.fsPath)));
    watcher?.onDidChange(reload);
    watcher?.onDidCreate(reload);
    watcher?.onDidDelete(reload);
    panel.onDidDispose(() => {
      disposed = true;
      watcher?.dispose();
      if (views.get(uri)?.view === view) views.delete(uri);
      view.dispose();
    });
  }
  const provider = {
    async resolveCustomTextEditor(document, panel) {
      if (document.uri.scheme === 'file') return attachSaved(document, panel);
      const project = await workspace.recover(document.uri);
      const binding = project.files.binding(document.uri);
      let row = pending.get(document.uri.toString());
      if (!row) {
        const entity = binding.entity;
        if (!['class', 'interface', 'primitive', 'type'].includes(entity?.kind) || entity.id !== binding.entityId)
          throw Error('This restored Class Workspace has no matching native class identity. Keep unsaved text and reopen the class from Object Explorer.');
        const native = project.provider.binding();
        row = { project, provider: native.provider, projectId: native.projectId, entityId: entity.id, entity, file: document.uri.toString() };
      }
      if (row.project !== project || binding.entityId !== row.entity.id) throw Error('Open this class from the native source catalogue.');
      pending.delete(document.uri.toString());
      let selectedDocument, selectedSnapshot, selectedCurrent = () => false;
      const currentDocument = () => !view.state().selectedId ? document :
        selectedCurrent() && row.selectedMember?.id === view.state().selectedId ? selectedDocument : undefined;
      const currentSnapshot = () => {
        const value = currentDocument();
        return value && selectedSnapshot ? { ...selectedSnapshot, uri: value.uri.toString(), text: value.getText(), version: value.version, dirty: value.isDirty } : undefined;
      };
      const view = shell.attach({ document, panel, row, selectedId: row.selectedMember?.id, services: {
        async openMember(member, { openNative = false, isCurrent = () => true } = {}) {
          if (!isCurrent()) return;
          row.selectedMember = member;
          selectedCurrent = isCurrent; selectedDocument = undefined; selectedSnapshot = undefined;
          if (member.system) return { available: false, readOnly: true, editorMode: 'native', owner: member.owner, member: member.name,
            kind: member.kind, text: member.signature || member.detail || member.name, reason: 'System declarations are read-only.' };
          const uri = await sourceUri(row, member.id);
          const nextDocument = await vscode.workspace.openTextDocument(uri);
          await vscode.languages.setTextDocumentLanguage(nextDocument, 'jade-nz');
          const native = row.project.files.binding(uri);
          if (!isCurrent()) return;
          selectedDocument = nextDocument;
          selectedSnapshot = { available: !member.inherited, editorMode: 'native', readOnly: member.inherited || !row.project.files.editable(native),
            owner: member.owner, member: member.name, kind: member.kind,
            ...(member.inherited ? { reason: 'This inherited declaration is read-only here. Open Original Source to edit its declaration explicitly.' } : {}) };
          if (openNative && !member.inherited) await original(row, member.id);
          if (isCurrent()) return currentSnapshot();
        },
        openOriginal: () => original(row, view.state().selectedId || undefined),
        save: () => {
          const value = currentDocument();
          if (!value || view.state().selectedId && (row.selectedMember?.inherited || row.selectedMember?.system)) throw Error('Save this declaration in its native source editor.');
          return value.save();
        },
        currentDocument,
        build: () => vscode.commands.executeCommand('jadeNative.compileClass', currentDocument()?.uri),
        runTests: () => vscode.commands.executeCommand('jadeNative.runLocalTests', currentDocument()?.uri),
        publish: () => vscode.commands.executeCommand('jadeNative.publishClass', currentDocument()?.uri)
      } });
      const key = keyFor(row);
      views.set(key, { panel, view, row, currentDocument });
      const changed = value => {
        const active = currentDocument(), document = value.document || value;
        if (!active || active.uri.toString() !== document.uri.toString() || !selectedCurrent()) return;
        const snapshot = currentSnapshot();
        if (snapshot) void view.updateDocument(snapshot, row.selectedMember.id).catch(error => workspace.reportError(error));
      };
      const subscriptions = [vscode.workspace.onDidChangeTextDocument?.(changed), vscode.workspace.onDidSaveTextDocument?.(changed)];
      panel.onDidDispose(() => {
        for (const subscription of subscriptions) subscription?.dispose();
        if (views.get(key)?.view === view) views.delete(key); view.dispose();
      });
    },
    dispose() { for (const { panel } of views.values()) panel.dispose(); views.clear(); shell.dispose(); }
  };
  context.subscriptions.push(vscode.window.registerCustomEditorProvider('jade.classWorkspace', provider, { supportsMultipleEditorsPerDocument: false }), provider);
  async function open(input) {
    const project = workspace.project(input?.project?.folder);
    if (project !== input.project) throw Error('The selected class has no current native project binding.');
    const type = input.typeEntity || input.entity;
    if (!['class', 'interface', 'primitive', 'type'].includes(type?.kind)) throw Error('Choose a class from the native source catalogue.');
    const nativeBinding = project.provider.binding();
    const row = { ...input, provider: nativeBinding.provider, projectId: nativeBinding.projectId, entityId: type.id,
      entity: type, ...(input.typeEntity ? { selectedMember: nativeMember(input.entity, type.name) } : {}) };
    const key = keyFor(row), existing = views.get(key);
    if (existing) { existing.panel.reveal(existing.panel.viewColumn); if (row.selectedMember) await existing.view.select(row.selectedMember.id); return { opened: true, reused: true }; }
    const uri = await sourceUri(row, type.id);
    row.file = uri.toString(); pending.set(row.file, row);
    try { await vscode.commands.executeCommand('vscode.openWith', uri, 'jade.classWorkspace', { preview: false }); }
    catch (error) { pending.delete(row.file); throw error; }
    return { opened: true, uri: row.file };
  }
  async function openWorkingClass(project, target) {
    if (workspace.project(project.folder) !== project) throw Error('The selected Working project changed.');
    const row = savedRow(project, await loadSaved(project, target));
    const uri = vscode.Uri.file(row.saved.snapshot.file);
    const existing = views.get(row.file);
    if (existing) {
      if (existing.row.project !== project) throw Error('The saved JOX is already open for another Working project.');
      existing.row.saved.snapshot = row.saved.snapshot;
      existing.panel.reveal(existing.panel.viewColumn);
      await existing.view.refresh();
      return { opened: true, reused: true, uri: row.file };
    }
    pending.set(row.file, row);
    try { await vscode.commands.executeCommand('vscode.openWith', uri, 'jade.classWorkspace', { preview: false }); }
    catch (error) { pending.delete(row.file); throw error; }
    return { opened: true, uri: row.file };
  }
  return { open, openWorkingClass, provider, activeDocument:uri=>{const view=[...views.values()].find(value=>value.panel.active),selected=view?.currentDocument();return !uri||uri.toString()===view?.row.file||uri.toString()===selected?.uri.toString()?selected:undefined;}, refresh: project => Promise.all([...views.values()].filter(value => !project || value.row.project === project).map(value => value.view.refresh())) };
}
module.exports = { createNativeClassWorkspaceModel, registerNativeClassWorkspaces };
