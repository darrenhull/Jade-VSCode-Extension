'use strict';
const { bindWorkingHierarchy } = require('./NativeClassCatalogue');
function registerNativeSourceExplorer(vscode, context, workspace, classWorkspaces) {
  const events = new vscode.EventEmitter();
  const pageSize = 100;
  let inspector;
  function workingItem(row) {
    const expandable = ['workingSchema', 'workingPage', 'workingClass', 'workingMemberPage'].includes(row.kind);
    const item = new vscode.TreeItem(row.label, expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.id = JSON.stringify([row.project.folder.uri.toString(), row.binding?.id, row.kind, row.schema, row.oid, row.offset]);
    item.description = row.description;
    if (row.kind === 'workingConnect') item.command = {
      command: 'jadeNative.connectWorkingObjectExplorer', title: 'Connect Database Objects', arguments: [row.project.folder]
    };
    if (row.kind === 'workingClass') item.command = {
      command: 'jadeNative.openWorkingObjectExplorerClass', title: 'Open saved JOX class', arguments: [row]
    };
    if (row.kind === 'workingMember' && !row.member.workingOnly) item.command = {
      command: 'jadeNative.openWorkingObjectExplorerClass', title: 'Open class member', arguments: [row]
    };
    if (row.kind === 'workingMember' && row.member.workingOnly)
      item.tooltip = [row.member.access, row.member.type, 'Working database · saved JOX unavailable'].filter(Boolean).join(' · ');
    return item;
  }
  async function workingChildren(project, binding, schema, offset = 0) {
    if (!binding.isCurrent()) return [];
    const page = schema ? await binding.classes(schema, offset) : await binding.schemas(offset);
    if (!page || !binding.isCurrent()) return [];
    const children = schema
      ? page.items.map(({name, oid, catalogueSnapshot}) => ({ kind: 'workingClass', project, binding, label: name, schema, oid, catalogueSnapshot,
        description: 'Working' }))
      : page.rows.map(({name, oid, total}) => ({ kind: 'workingSchema', project, binding, label: name, schema: name, oid,
        description: 'Working · ' + total.toLocaleString() + ' classes' }));
    const next = schema ? page.nextOffset : page.next_offset;
    if (next !== null) children.push({ kind: 'workingPage', label: 'More…', project, binding, schema, offset: next });
    return children;
  }
  function workingClassIdentity(row) {
    return { schema: row.schema, name: row.label, oid: row.oid, catalogueSnapshot: row.catalogueSnapshot };
  }
  async function workingMembers(owner, offset = 0) {
    if (!owner.binding.isCurrent()) return [];
    const selected = workingClassIdentity(owner);
    const scope = { owner, project: owner.project, binding: owner.binding, schema: owner.schema };
    const loadHierarchy = bindWorkingHierarchy(owner.binding, selected);
    let page;
    try {
      page = await classWorkspaces.browseWorkingClassMembers(owner.project, {schema: selected.schema, name: selected.name}, {
        loadHierarchy, includeInherited: false, offset, limit: pageSize,
        onChange: () => { if (owner.binding.isCurrent()) events.fire(owner); }
      });
    } catch (error) {
      if (!owner.binding.isCurrent()) return [];
      if (error.code !== 'JADE_SELECTED_SAVED_CLASS_MISSING') throw error;
      try {
        const {members} = await loadHierarchy({offset, limit: pageSize});
        page = {items: members.rows.map(member => ({...member, workingOnly: true})), nextOffset: members.nextOffset};
      } catch (cause) {
        if (!owner.binding.isCurrent()) return [];
        if (cause.code !== 'JADE_INSPECTION_HIERARCHY_UNAVAILABLE') throw cause;
        return [{...scope, kind: 'workingHierarchyUnavailable', label: 'Update Jade CLI to browse deployed members', oid: owner.oid}];
      }
    }
    if (!owner.binding.isCurrent()) return [];
    const labels = {method: 'Method', typeMethod: 'Type method', constant: 'Constant', property: 'Property', reference: 'Reference'};
    const rows = page.items.map(member => ({ ...scope, kind: 'workingMember', label: member.name,
      oid: member.oid || member.id, member,
      description: [labels[member.kind], member.workingOnly ? 'Working database' : 'Saved JOX'].filter(Boolean).join(' · ') }));
    if (page.nextOffset !== null) rows.push({ ...scope, kind: 'workingMemberPage', label: 'More members…',
      oid: owner.oid, offset: page.nextOffset });
    return rows;
  }
  const provider = {
    onDidChangeTreeData: events.event,
    getTreeItem(row) {
      if (row.kind.startsWith('working')) return workingItem(row);
      const label = row.label || row.entity?.name || row.project.folder.name;
      const expandable = row.queryKind || row.kind === 'project';
      const item = new vscode.TreeItem(label, expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.id = JSON.stringify([row.project.folder.uri.toString(), row.entity?.id || row.parentId || '', row.kind, row.offset || 0,
        ...(row.kind === 'page' ? [row.queryKind] : []),
        ...(row.kind === 'project' && row.project.explorerRevision ? ['view', row.project.explorerRevision] : [])]);
      item.description = row.entity?.signature || row.entity?.qualifiedName?.schema;
      item.contextValue = !row.entity ? 'jadeSourceProject' : row.entity.kind === 'schema' ? 'jadeSourceSchema'
        : ['class', 'interface', 'primitive', 'type'].includes(row.entity.kind) ? 'jadeSourceClass'
          : row.entity.kind === 'method' ? 'jadeSourceMethod' : 'jadeSourceMember';
      if (row.entity && row.entity.kind !== 'schema') item.command = { command: item.contextValue === 'jadeSourceClass' ? 'jadeNative.openClassWorkspace' : 'jadeNative.showClassMember', title: 'Open Jade source', arguments: [row] };
      return item;
    },
    async getChildren(row) {
      if (!row) return workspace.folders().map(folder => ({ kind: 'project', project: workspace.project(folder) }));
      if (row.kind === 'workingSchema' || row.kind === 'workingPage')
        return workingChildren(row.project, row.binding, row.schema, row.offset);
      if (row.kind === 'workingClass') return workingMembers(row);
      if (row.kind === 'workingMemberPage') return workingMembers(row.owner, row.offset);
      if (row.kind.startsWith('working')) return [];
      if (row.kind === 'project' && inspector) {
        const folder = row.project.folder;
        const current = inspector.workingCatalogue(folder);
        if (current) return workingChildren(row.project, current);
        if (await inspector.hasWorkingConfiguration(folder)) {
          const connected = inspector.workingCatalogue(folder);
          if (connected) return workingChildren(row.project, connected);
          return [{ kind: 'workingConnect', label: 'Connect Database Objects', project: row.project }];
        }
      }
      const project = await workspace.ensurePrepared(row.project.folder);
      if (row.kind !== 'project' && row.generation !== project.provider.binding().generation) throw Error('The source catalogue changed. Refresh Classes before continuing.');
      const kind = row.kind === 'project' ? 'schema' : row.queryKind;
      if (!kind) return [];
      const page = await project.provider.query({ kind, parentId: row.parentId || row.entity?.id, offset: row.offset || 0, limit: pageSize });
      const generation = page.generation;
      const children = page.items.map(entity => ({ kind: 'entity', project, entity, generation,
        ...(kind === 'member' ? { typeEntity: row.typeEntity || row.entity } : {}),
        queryKind: entity.kind === 'schema' ? 'type' : ['class', 'interface', 'primitive', 'type'].includes(entity.kind) ? 'member' : undefined }));
      if (page.nextOffset !== null) children.push({ kind: 'page', label: 'MoreÃ¢â‚¬Â¦', project, generation, queryKind: kind,
        parentId: row.parentId || row.entity?.id, offset: page.nextOffset,
        ...(kind === 'member' ? { typeEntity: row.typeEntity || row.entity } : {}) });
      return children;
    }
  };
  const view = vscode.window.createTreeView('jadeNative.classes', { treeDataProvider: provider, showCollapseAll: true });
  context.subscriptions.push(events, view);
  if (workspace.onDidInvalidateSource) context.subscriptions.push(workspace.onDidInvalidateSource(() => events.fire()));
  const open = async row => {
    if (!row?.project || !row.entity?.id) throw Error('Select a member from the native source catalogue.');
    if (row.generation && row.generation !== row.project.provider.binding().generation)
      throw Error('The source catalogue changed. Refresh Classes before opening this member.');
    return workspace.open(row.project, row.entity.id);
  };
  for (const id of ['jadeNative.showClassMember', 'jadeNative.previewClassMember', 'jadeNative.openOriginalSource'])
    context.subscriptions.push(vscode.commands.registerCommand(id, open));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.openClassWorkspace', row => classWorkspaces.openCatalogueClass(row)));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.connectWorkingObjectExplorer', folder =>
    inspector?.connectWorkingProject(folder.uri.fsPath)));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.openWorkingObjectExplorerClass', async row => {
    const owner = row?.kind === 'workingMember' ? row.owner : row;
    if (owner?.kind !== 'workingClass' || !owner.binding.isCurrent())
      throw Error('The Working catalogue changed. Expand its schema and choose the class again.');
    const selected = workingClassIdentity(owner);
    try {
      return await classWorkspaces.openWorkingClass(owner.project, { schema: selected.schema, name: selected.name }, {
        loadHierarchy: bindWorkingHierarchy(owner.binding, selected), member: row.member
      });
    } catch (error) {
      if (error.code !== 'JADE_SELECTED_SAVED_CLASS_MISSING') throw error;
      return vscode.window.showInformationMessage(error.message);
    }
  }));
  const refresh = async () => {
    for (const folder of workspace.folders()) {
      const current = inspector?.workingCatalogue(folder);
      if (current) await current.refresh();
      else if (!await inspector?.hasWorkingConfiguration(folder)) await workspace.refresh(folder);
    }
    events.fire();
  };
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.refreshClassView', refresh));
  if (vscode.workspace.onDidChangeWorkspaceFolders)
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => events.fire()));
  return { provider, view, open, refresh, changed: async project => { await classWorkspaces.refresh(project); events.fire(); },
    bindWorkingInspector(value) {
      inspector = value;
      context.subscriptions.push(value.onDidChangeCatalogue(() => events.fire()));
      if (value.watchInspectionView) context.subscriptions.push(value.watchInspectionView(view));
    }
  };
}
module.exports = { registerNativeSourceExplorer };
