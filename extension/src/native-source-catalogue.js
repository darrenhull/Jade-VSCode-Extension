'use strict';
const { bindWorkingHierarchy } = require('./NativeClassCatalogue');
const { registerClassCatalogue } = require('./class-catalogue');
function registerNativeSourceCatalogue(vscode, context, workspace, classWorkspaces) {
  let project, inspector, selectedWorking;
  const catalogue = registerClassCatalogue(vscode, context, {
    scope: 'workspace', label: 'Object Explorer â€” Classes',
    getPage: async filter => {
      if (!project) throw Error('Choose a Jade source project.');
      const selected = project;
      const current = await workspace.ensurePrepared(selected.folder);
      if (project !== selected) throw Error('The selected source project changed while preparing class search.');
      project = current;
      let parentId;
      if (filter.schema) {
        const schemas = await current.provider.query({ kind: 'schema', search: filter.schema, offset: 0, limit: 100 });
        const matching = schemas.items.filter(item => item.name === filter.schema);
        if (matching.length !== 1) throw Error('The selected schema is no longer available in the native catalogue.');
        parentId = matching[0].id;
      }
      const page = await current.provider.query({ kind: 'type', parentId, search: filter.query || '', offset: filter.offset || 0, limit: 100 });
      const rows = page.items.map(entity => ({ provider: 'jox', entityId: entity.id, nativeEntity: entity,
        projectId: page.projectId, projectName: current.folder.name, schema: entity.qualifiedName?.schema,
        name: entity.name, kind: entity.kind, superclass: entity.metadata?.baseClass?.name }));
      return { rows, generation: page.generation, page: { items: rows, total: page.total, offset: page.offset, limit: page.limit,
        hasMore: page.nextOffset !== null, nextOffset: page.nextOffset, hasPrevious: page.offset > 0,
        previousOffset: Math.max(0, page.offset - page.limit), label: page.total ? (page.offset + 1) + 'â€“' + (page.offset + rows.length) + ' of ' + page.total + ' types' : '0 types' } };
    },
    refreshPage: async () => { if (project) await workspace.refresh(project.folder); },
    openClass: (row, metadata) => {
      const binding = project.provider.binding();
      if (metadata.generation !== binding.generation || row.projectId !== binding.projectId)
        throw Error('The source catalogue changed. Refresh Classes before opening this type.');
      return classWorkspaces.open({ project, entity: row.nativeEntity });
    }
  });
  if (workspace.onDidInvalidateSource) context.subscriptions.push(workspace.onDidInvalidateSource(selected => {
    if (project?.folder.uri.toString() !== selected.folder.uri.toString()) return;
    project = selected;
    catalogue.invalidate({deferred:true});
  }));
  function currentWorking() {
    const selected = selectedWorking;
    if (!selected?.binding?.isCurrent()) throw Error('The Working connection changed. Reopen Object Explorer class search.');
    return selected;
  }
  const workingSearch = registerClassCatalogue(vscode, context, {
    scope: 'working', label: 'Object Explorer — Working Classes',
    presentation: { hideSchema: true, searchLabel: 'Class name', placeholder: 'Search classes in this schema',
      intro: 'Search deployed classes in the selected Working schema.' },
    async getPage(filter) {
      const selected = currentWorking();
      const page = await selected.binding.searchClasses(selected.schema, filter);
      if (!page || currentWorking() !== selected) throw Error('The Working connection changed during class search.');
      return { rows: page.items, page, generation: selected.binding.id, scope: selected.binding.id,
        label: 'Working classes · ' + selected.schema };
    },
    async refreshPage() {
      const selected = currentWorking();
      await selected.binding.refresh();
      if (selectedWorking !== selected) return;
      selectedWorking = { ...selected, binding: inspector.workingCatalogue(selected.project.folder) };
      currentWorking();
    },
    openClass(row, metadata) {
      const selected = currentWorking();
      if (metadata.generation !== selected.binding.id || row.schema !== selected.schema ||
          workspace.project(selected.project.folder) !== selected.project)
        throw Error('The Working class selection changed. Reopen class search.');
      const identity = { schema: row.schema, name: row.name };
      const classSelection = { ...identity, oid: row.oid, catalogueSnapshot: row.catalogueSnapshot };
      return classWorkspaces.openWorkingClass(selected.project, identity, {
        loadHierarchy: bindWorkingHierarchy(selected.binding, classSelection)
      });
    },
  });
  const chooseFolder = async row => {
    let folder = row?.project?.folder;
    if (!folder) folder = workspace.folders().length === 1 ? workspace.folders()[0]
      : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose the Jade source project' });
    return folder;
  };
  const showSaved = async (folder, row) => {
    project = await workspace.ensurePrepared(folder);
    return catalogue.show(row?.entity?.kind === 'schema' ? { schema: row.entity.name } : {});
  };
  const show = async row => {
    const folder = await chooseFolder(row);
    if (folder) return showSaved(folder, row);
  };
  async function chooseWorkingSchema(binding, row) {
    if (row?.kind === 'workingSchema' && row.binding?.id === binding.id) return row.schema;
    let offset = 0;
    while (binding.isCurrent()) {
      const page = await binding.schemas(offset);
      if (!page || !binding.isCurrent()) return;
      const schemas = page.rows.map(value => ({ label: value.name, schema: value.name,
        description: value.total.toLocaleString() + ' classes' }));
      if (offset) schemas.push({ label: 'Previous schemas…', offset: Math.max(0, offset - 100) });
      if (page.next_offset !== null) schemas.push({ label: 'More schemas…', offset: page.next_offset });
      const choice = await vscode.window.showQuickPick(schemas, { title: 'Choose a Working schema' });
      if (!choice || !binding.isCurrent()) return;
      if (choice.schema) return choice.schema;
      offset = choice.offset;
    }
  }
  async function showExplorer(row) {
    const folder = await chooseFolder(row);
    if (!folder) return;
    let binding = inspector?.workingCatalogue(folder);
    if (!binding) {
      if (!await inspector?.hasWorkingConfiguration(folder)) return showSaved(folder, row);
      binding = inspector.workingCatalogue(folder);
      if (!binding) {
        const action = 'Connect Database Objects';
        const choice = await vscode.window.showInformationMessage('Connect to Working to search deployed classes.', action);
        if (choice !== action) return;
        await inspector.connectWorkingProject(folder.uri.fsPath);
        binding = inspector.workingCatalogue(folder);
        if (!binding) return;
      }
    }
    const schema = await chooseWorkingSchema(binding, row);
    if (!schema || !binding.isCurrent()) return;
    selectedWorking = { project: workspace.project(folder), binding, schema };
    return workingSearch.show({ schema });
  }
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.browseSourceClasses', show));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.browseObjectExplorerClasses', showExplorer));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.findSourceClass', async (name, schema, projectRoot) => {
    if (!name || !schema) return showExplorer();
    const row = await workspace.findClass(name, schema, projectRoot);
    return row ? classWorkspaces.open(row) : { opened: false, reason: 'No matching native source declaration was found.' };
  }));
  return { show, changed: selected => selected === project ? catalogue.refresh() : undefined, refresh: catalogue.refresh, snapshot: catalogue.snapshot, get panel() { return catalogue.panel; },
    bindWorkingInspector(value) {
      inspector = value;
      context.subscriptions.push(value.onDidChangeCatalogue(() => {
        if (workingSearch.panel && !selectedWorking?.binding?.isCurrent()) workingSearch.invalidate({deferred:true});
      }));
    }
  };
}
module.exports = { registerNativeSourceCatalogue };
