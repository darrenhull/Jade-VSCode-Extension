'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { createClassWorkspaces } = require('./class-workspace');
const { identifier, parseClass, rawSavedMethodOffset, createSavedClassCache, loadSelectedJoxClass, loadSavedSuperclasses } = require('./selected-jox-class');
const { loadWorkingClassHierarchy, loadWorkingDeclaringIdentity } = require('./working-class-hierarchy');
const MAX_CACHED_CLASSES = 24, MAX_CACHED_BYTES = 64 * 1024 * 1024;
const NAVIGATION_ACTIVATION_MS = 300;
const catalogueSavedClassTags = new Set(['Class', 'CollClass', 'GUIClass', 'ExceptionClass',
  'JadeWebServicesClass', 'JadeWebServiceConsumerClass', 'JadeWebServiceProviderClass', 'JadeWebServiceSoapHeaderClass']);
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

function inheritedDeclarations(snapshot, classes) {
  const members = snapshot.members.map(member => ({ member, origin: snapshot }));
  const memberKey = member => JSON.stringify([member.kind === 'reference' ? 'property' : member.kind, member.name]);
  const seen = new Set(snapshot.members.map(memberKey));
  for (const origin of classes) {
    for (const member of origin.members) {
      const key = memberKey(member);
      if (seen.has(key)) continue;
      seen.add(key);
      const outsideSchema = origin.schema !== snapshot.schema;
      const hidden = member.access === 'private' || (outsideSchema &&
        ['subschemaHidden', 'systemOnly', 'unpublished'].includes(member.subAccess));
      if (!hidden)
        members.push({ member: { ...member, inherited: true, declaringClass: origin.name, declaringSchema: origin.schema }, origin });
    }
  }
  return members;
}

async function savedClassSnapshot(row, state, fileUri, loadHierarchy) {
  if (row.saved.error) throw row.saved.error;
  const { snapshot, target } = row.saved;
  const allowInherited = Boolean(snapshot.superclass || row.saved.loadHierarchy || loadHierarchy);
  if (row.saved.query?.isCurrent?.() === false) {
    row.saved.inheritance = undefined;
    row.saved.workingCache = {};
  }
  const hierarchy = state.includeInherited && allowInherited
    ? await (row.saved.inheritance ??= (async () => {
      let error;
      try {
        const supplied = row.saved.loadHierarchy;
        const query = supplied && supplied.isCurrent?.() !== false ? supplied : await loadHierarchy?.(row.project, row.saved.target);
        row.saved.query = query;
        if (query) return await loadWorkingClassHierarchy(snapshot, query,
          { working: row.saved.workingCache, saved: row.saved.cache, selected: target });
      } catch (cause) { error = cause.message; }
      try { return { ...await loadSavedSuperclasses(snapshot, [], row.saved.cache), error }; }
      catch (cause) { return { classes: [], error: cause.message }; }
    })())
    : { classes: [] };
  if (state.includeInherited && row.saved.snapshot === snapshot) {
    row.saved.visibleAncestors = hierarchy.classes;
    row.saved.deployed = hierarchy.deployed;
    if (hierarchy.observed) row.saved.watch(hierarchy.observed);
  }
  const query = (state.query || '').toLowerCase();
  const declarations = inheritedDeclarations(snapshot, hierarchy.classes);
  const members = declarations.filter(({ member }) => (!state.kind || state.kind === 'all' || state.kind === member.kind) &&
    (!query || member.name.toLowerCase().includes(query)));
  const groups = new Map(), counts = new Map();
  for (const { member } of declarations) {
    const label = groupNames[member.kind];
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const offset = state.offset || 0, limit = state.limit || 100;
  const display = ({ member: { text, start, end, sourceStart, sourceEnd, ...member }, origin }) => ({ ...member,
    ...(member.kind === 'constant' && text ? { detail: text.slice(0, 512) } : {}),
    ...(origin.file ? { file: fileUri(origin.file), editableSource: !member.inherited ||
      Boolean(member.sourceStyle && ['method', 'typeMethod'].includes(member.kind) && !member.system) } : {}) });
  const items = members.slice(offset, offset + limit).map(display);
  for (const member of items) {
    const label = groupNames[member.kind];
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(member);
  }
  const selected = declarations.find(({ member }) => member.id === state.selectedId);
  const parent = hierarchy.classes[0];
  const inheritedReason = hierarchy.error || (hierarchy.unavailable
    ? 'Saved JOX was unavailable for superclass ' + hierarchy.unavailable + '.'
    : 'Inherited members use saved JOX when available and read-only Working declarations otherwise.');
  return { identity: { provider: row.provider, projectId: row.projectId, entityId: row.entityId,
    name: target.name, owner: target.name, schema: target.schema, superclass: snapshot.superclass || parent?.name,
    qualifiedName: target.schema + '::' + target.name, projectRoot: row.project.folder.uri.fsPath, file: row.file },
    groups: [...groups].map(([label, items]) => ({ label, items })), items,
    selected: selected && display(selected), total: members.length, offset, hasMore: offset + limit < members.length,
    inheritedAvailable: allowInherited, inheritedReason: allowInherited ? inheritedReason : undefined,
    ...(members.length ? {} : declarations.length ? {
      emptyTitle: 'No members match these filters',
      emptyDetail: 'Try another name or clear the filters.',
    } : {
      emptyTitle: 'No members declared in this saved class',
      emptyDetail: state.includeInherited && (hierarchy.unavailable || hierarchy.error)
        ? inheritedReason
        : allowInherited && !state.includeInherited ? 'Select Inherited to look for superclass members.' : undefined,
      emptyClearFilters: false,
    }),
    overview: { source: row.file, counts: [...counts].map(([label, count]) => ({ label, count })),
      ...(target.schema !== snapshot.schema || target.name !== snapshot.name
        ? { description: 'Saved source is declared in ' + snapshot.schema + '::' + snapshot.name + '.' } : {}),
      ancestry: hierarchy.classes.map(({ schema, name, workingOnly }) => ({ schema, name, workingOnly })),
      ...(parent?.file ? { superclassIdentity: { schema: parent.schema, name: parent.name } }
        : { superclassReason: parent?.workingOnly ? 'Superclass declarations are available from Working.' : inheritedReason }) } };
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n?/g, '\n');
}

function savedSourcePosition(vscode, text, offset) {
  // JOX positions belong to the raw file. VS Code may normalize its line endings
  // on open, but the line and UTF-16 column of a declaration stay the same.
  const lines = normalizeLineEndings(text.slice(0, offset)).split('\n');
  return new vscode.Position(lines.length - 1, lines.at(-1).length);
}

function registerNativeClassWorkspaces(vscode, context, workspace, options = {}) {
  const model = createNativeClassWorkspaceModel({ workspace }), pending = new Map(), views = new Map();
  const savedDocumentStates = new WeakMap();
  let workingHierarchy;
  const savedRows = new Map();
  const savedAliasesKey = 'jadeNative.savedWorkingClassAliases';
  const savedAliases = new Map(Object.entries(context.workspaceState?.get(savedAliasesKey) || {}).slice(-MAX_CACHED_CLASSES));
  const aliasKey = (project, uri) => JSON.stringify([project.folder.uri.toString(), uri]);
  const sameClass = (a, b) => a.schema === b.schema && a.name === b.name;
  async function rememberAlias(row) {
    const key = aliasKey(row.project, row.file);
    const { target, snapshot } = row.saved;
    const previous = savedAliases.delete(key);
    if (!sameClass(target, snapshot)) savedAliases.set(key, target);
    else if (!previous) return;
    if (savedAliases.size > MAX_CACHED_CLASSES) savedAliases.delete(savedAliases.keys().next().value);
    // Memento writes can fail without affecting the live editor or saved source.
    try { await context.workspaceState?.update(savedAliasesKey, Object.fromEntries(savedAliases)); } catch {}
  }
  const keyFor = row => JSON.stringify([row.project.provider.binding().projectId, row.entity.id]);
  const sourceUri = async (row, entityId) => row.project.files.open(entityId);
  const original = async (row, id) => workspace.open(row.project, id || row.entity.id, undefined, { viewColumn: vscode.ViewColumn.Beside });
  const loadSaved = (project, target, cache) => loadSelectedJoxClass(project.provider.root, project.provider.config, target, cache);
  const savedKey = (project, target) => JSON.stringify([project.folder.uri.toString(), target.schema, target.name]);
  const forgetSaved = row => { for (const watcher of row.saved.watchers.values()) watcher.dispose(); row.saved.watchers.clear(); };
  const savedRow = (project, target, snapshot, cache, workingCache, loadHierarchy) => ({
    project, provider: 'saved-jox', projectId: project.folder.uri.toString(),
    entityId: JSON.stringify([target.schema, target.name]),
    entity: { name: target.name, qualifiedName: { schema: target.schema } },
    file: vscode.Uri.file(snapshot.file).toString(),
    saved: { target, snapshot, loadHierarchy, cache, workingCache, watchers: new Map() },
  });
  function trimSavedRows() {
    const inactive = [...savedRows].filter(([, row]) => !views.has(row.file) && !pending.has(row.file));
    let bytes = inactive.reduce((sum, [, row]) => sum + row.saved.cache.bytes, 0);
    while (inactive.length > MAX_CACHED_CLASSES || bytes > MAX_CACHED_BYTES) {
      const [key, row] = inactive.shift();
      bytes -= row.saved.cache.bytes;
      savedRows.delete(key);
      forgetSaved(row);
    }
  }
  function resetSaved(row) {
    row.saved.inheritance = row.saved.visibleAncestors = row.saved.deployed = row.saved.error = undefined;
  }
  function installSavedWatchers(row) {
    row.saved.watch = ancestors => {
      if (!vscode.workspace.createFileSystemWatcher) return;
      const snapshot = row.saved.snapshot;
      const desired = new Set([snapshot.file, ...ancestors]);
      if (snapshot.schema !== row.saved.target.schema || snapshot.name !== row.saved.target.name)
        desired.add(path.join(snapshot.directory, row.saved.target.schema, 'types', row.saved.target.name + '.jox'));
      for (const [file, watcher] of row.saved.watchers) {
        if (!desired.has(file)) { watcher.dispose(); row.saved.watchers.delete(file); }
      }
      for (const file of desired) {
        const relative = path.relative(snapshot.directory, file);
        if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || row.saved.watchers.has(file)) continue;
        // A fixed relative file pattern can also observe a currently missing ancestor.
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(snapshot.directory,
          relative.split(path.sep).join('/')));
        watcher.onDidChange(() => changeSaved(row));
        watcher.onDidCreate(() => changeSaved(row));
        watcher.onDidDelete(() => changeSaved(row));
        row.saved.watchers.set(file, watcher);
      }
    };
    row.saved.watch([]);
  }
  async function changeSaved(row) {
    resetSaved(row);
    row.saved.onChange?.();
    const view = views.get(row.file);
    if (view?.row === row) await view.reload?.();
  }
  function missingSavedClass(target, declaring) {
    const candidate = type => type.schema + '/types/' + type.name + '.jox';
    const expected = declaring ? candidate(target) + ' or ' + candidate(declaring) : candidate(target);
    return Object.assign(Error('Saved JOX is unavailable for ' + target.schema + '::' + target.name +
      '. Expected ' + expected + ' in the configured schemas folder. Check the checkout or expand the class for deployed metadata.'),
    { code: 'JADE_SELECTED_SAVED_CLASS_MISSING' });
  }
  async function resolveSavedSelection(project, target, cache, workingCache, supplied, restoredOrigin) {
    try { return { snapshot: await loadSaved(project, target, cache), query: supplied }; }
    catch (error) { if (error.code !== 'JADE_SELECTED_SAVED_CLASS_MISSING') throw error; }
    const query = supplied && supplied.isCurrent?.() !== false ? supplied : await workingHierarchy?.(project, target);
    if (!query) {
      if (restoredOrigin) return { snapshot: await loadSaved(project, restoredOrigin, cache) };
      throw missingSavedClass(target);
    }

    let declaring;
    try { declaring = await loadWorkingDeclaringIdentity(target, query, workingCache); }
    catch (error) {
      if (error.code === 'JADE_INSPECTION_HIERARCHY_UNAVAILABLE') throw missingSavedClass(target);
      throw error;
    }
    if (target.schema === declaring.schema && target.name === declaring.name) throw missingSavedClass(target);
    try { return { snapshot: await loadSaved(project, declaring, cache), query }; }
    catch (error) {
      if (error.code === 'JADE_SELECTED_SAVED_CLASS_MISSING') throw missingSavedClass(target, declaring);
      throw error;
    }
  }
  async function getSavedRow(project, target, { loadHierarchy, onChange, restoredOrigin, exactCatalogue = false } = {}) {
    const key = savedKey(project, target);
    let row = savedRows.get(key);
    const cache = row?.saved.cache ?? createSavedClassCache(), previous = row?.saved.loadHierarchy;
    const supplied = loadHierarchy ?? previous;
    const newWorking = (previous?.cacheKey ?? previous) !== (supplied?.cacheKey ?? supplied);
    const workingCache = newWorking ? {} : row?.saved.workingCache ?? {};
    restoredOrigin ??= row?.saved.restoredOrigin;
    let selection;
    if (exactCatalogue) {
      let snapshot;
      try { snapshot = await loadSaved(project, target, cache); }
      catch (error) {
        if (['JADE_SELECTED_SAVED_CLASS_MISSING', 'ENOENT', 'ENOTDIR'].includes(error.code) ||
            ['ENOENT', 'ENOTDIR'].includes(error.cause?.code)) return undefined;
        throw error;
      }
      if (!catalogueSavedClassTags.has(snapshot.tag)) return undefined;
      selection = { snapshot, query: supplied };
    } else {
      selection = await resolveSavedSelection(project, target, cache, workingCache, supplied, restoredOrigin);
    }
    const { snapshot, query } = selection;
    if (!row || row.project !== project || row.file !== vscode.Uri.file(snapshot.file).toString()) {
      if (row && !views.has(row.file)) forgetSaved(row);
      row = savedRow(project, target, snapshot, cache, workingCache, query);
      installSavedWatchers(row);
    }
    row.saved.loadHierarchy = query;
    row.saved.restoredOrigin = restoredOrigin;
    row.saved.workingCache = workingCache;
    if (onChange) row.saved.onChange = onChange;
    if (row.saved.snapshot !== snapshot || newWorking) {
      row.saved.snapshot = snapshot;
      resetSaved(row);
    }
    savedRows.delete(key);
    savedRows.set(key, row);
    trimSavedRows();
    return row;
  }
  async function browseWorkingClassMembers(project, target, { loadHierarchy, onChange, includeInherited = true, offset = 0, limit = 100 } = {}) {
    if (workspace.project(project.folder) !== project) throw Error('The selected Working project changed.');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw Error('The Working class member page is outside its bounds.');
    const row = await getSavedRow(project, target, { loadHierarchy, onChange });
    const result = await savedClassSnapshot(row, { offset, limit, includeInherited }, file => vscode.Uri.file(file).toString(), workingHierarchy);
    trimSavedRows();
    return { items: result.items, total: result.total, offset, limit, nextOffset: result.hasMore ? offset + limit : null };
  }
  const originalSaved = async (row, id, { isCurrent = () => true } = {}) => {
    const snapshot = await loadSaved(row.project, row.saved.snapshot, row.saved.cache);
    if (row.file !== vscode.Uri.file(snapshot.file).toString()) throw Error('The saved JOX source moved. Reopen the class from Object Explorer.');
    let origin = snapshot, member = id ? snapshot.members.find(value => value.id === id) : snapshot;
    if (!member && id) {
      const ancestors = (await loadSavedSuperclasses(snapshot, row.saved.query?.isCurrent?.() === false ? [] : row.saved.deployed, row.saved.cache)).classes.filter(value => value.file);
      const inherited = inheritedDeclarations(snapshot, ancestors).find(entry => entry.member.id === id);
      if (inherited) ({ origin, member } = inherited);
    }
    if (!member) throw Error('This member is no longer available in the saved JOX class.');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(origin.file));
    if (!isCurrent()) return;
    const text = document.getText();
    const exactText = text === origin.text;
    const sameSource = exactText || normalizeLineEndings(text) === normalizeLineEndings(origin.text);
    if (!sameSource && !document.isDirty)
      throw Error('VS Code decoded the saved JOX differently. Open it with its source encoding.');
    let selection;
    if (sameSource) {
      const position = offset => exactText ? document.positionAt(offset) : savedSourcePosition(vscode, origin.text, offset);
      selection = new vscode.Range(position(member.sourceStart ?? member.start), position(member.sourceEnd ?? member.end));
    } else if (id && text.length <= 32 * 1024 * 1024) {
      try {
        const current = parseClass(text, origin.file, origin, origin.directory).members.find(value => value.id === id);
        if (current) selection = new vscode.Range(document.positionAt(current.sourceStart ?? current.start),
          document.positionAt(current.sourceEnd ?? current.end));
      } catch { /* Keep the already-open dirty source even if its XML is incomplete. */ }
    }
    const sourceUri = document.uri.toString();
    const existing = [vscode.window.activeTextEditor, ...(vscode.window.visibleTextEditors || [])]
      .find(editor => editor?.viewColumn > 0 && editor.document.uri.toString() === sourceUri);
    return vscode.window.showTextDocument(document, { viewColumn: existing?.viewColumn ?? vscode.ViewColumn.Beside,
      preview: false, selection });
  };
  const shell = createClassWorkspaces(vscode, context, {
    load: (row, state) => row.saved ? savedClassSnapshot(row, state, file => vscode.Uri.file(file).toString(), workingHierarchy) : model.load(row, state),
    onOriginal: (row, id) => row.saved ? originalSaved(row, id) : original(row, id),
    onSuperclass: (row, target) => row.saved && openWorkingClass(row.project, target),
    onBack: row => options.back?.(row),
    onInstances: row => options.instances?.({ schema: row.entity.qualifiedName?.schema, className: row.entity.name, projectRoot: row.project.folder.uri.fsPath })
  });
  async function attachSaved(document, panel) {
    const documentUri = document.uri.toString();
    let uri = documentUri, file = document.uri.fsPath;
    let row = pending.get(uri);
    if (!row) {
      file = await fs.realpath(file);
      uri = vscode.Uri.file(file).toString();
      row = pending.get(uri);
    }
    const explicitlyOpened = Boolean(row);
    if (!row) {
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      if (!folder) throw Error('Open the saved JOX class from its Working project in Object Explorer.');
      const project = workspace.project(folder);
      const origin = { schema: path.basename(path.dirname(path.dirname(file))), name: path.basename(file, '.jox') };
      const alias = savedAliases.get(aliasKey(project, uri));
      row = alias ? await getSavedRow(project, alias, { restoredOrigin: origin }) : await getSavedRow(project, origin);
    }
    if (row.file !== uri || workspace.project(row.project.folder) !== row.project)
      throw Error('The selected saved JOX does not match this Working project.');
    pending.delete(uri);
    if (explicitlyOpened) await rememberAlias(row);
    let view, activeSource, finishActivation, navigationRevision = 0;
    const entryFor = id => inheritedDeclarations(row.saved.snapshot, row.saved.visibleAncestors || [])
      .find(entry => entry.member.id === id);
    const originIsCurrent = ({ member, origin }) => member.inherited
      ? row.saved.visibleAncestors?.includes(origin) : row.saved.snapshot === origin;
    const sourceFor = id => activeSource?.member.id === id && !activeSource.document.isClosed &&
      originIsCurrent(activeSource) ? activeSource : undefined;
    const currentSource = () => {
      const id = view?.state().selectedId;
      return id ? sourceFor(id) : { document, origin: row.saved.snapshot };
    };
    const currentDocument = () => currentSource()?.document;
    const sourceAction = async (command, methods) => {
      const source = currentSource()?.origin;
      if (!source) throw Error('This member has no current saved JOX source.');
      const selected = await workspace.findClass(source.name, source.schema, row.project.provider.root);
      if (!selected) throw Error('The saved JOX class could not be resolved by the native source provider.');
      return vscode.commands.executeCommand(command, selected, methods);
    };
    function stateFor(source) {
      const target = source.document;
      let state = savedDocumentStates.get(target);
      if (!state) { state = {}; savedDocumentStates.set(target, state); }
      return state;
    }
    function liveMember(source) {
      const { document: target, origin, member } = source;
      const state = stateFor(source);
      if (state.recentEdit?.version === target.version && state.recentEdit.member.id === member.id) return state.recentEdit.member;
      if (state.version !== target.version || state.origin !== origin) {
        state.version = target.version;
        state.origin = origin;
        state.parsed = undefined;
        const text = target.getText();
        if (text.length <= 32 * 1024 * 1024 &&
            (!member.inherited || target.isDirty || normalizeLineEndings(text) === normalizeLineEndings(origin.text))) {
          try { state.parsed = parseClass(text, origin.file, origin, origin.directory); }
          catch { /* The Original Source editor may have incomplete XML. */ }
        }
      }
      return state.parsed?.members.find(value => value.id === member.id);
    }
    function editableMember(source) {
      const live = source && liveMember(source);
      return live?.sourceStyle && ['method', 'typeMethod'].includes(live.kind) && live.text.length <= 262144 ? live : undefined;
    }
    function cancelNavigation() {
      ++navigationRevision;
      finishActivation?.(false);
    }
    function waitForActivation() {
      if (!panel.visible || !panel.onDidChangeViewState) return false;
      // The click reaches the webview before the editor group reports it active.
      return new Promise(resolve => {
        const finish = active => {
          clearTimeout(timer);
          listener.dispose();
          finishActivation = undefined;
          resolve(active);
        };
        const timer = setTimeout(() => finish(false), NAVIGATION_ACTIVATION_MS);
        const listener = panel.onDidChangeViewState(({ webviewPanel }) => {
          if (webviewPanel.active || !webviewPanel.visible) finish(webviewPanel.active);
        });
        finishActivation = finish;
      });
    }
    async function navigateMember(member, request, selectionIsCurrent) {
      cancelNavigation();
      const navigation = navigationRevision;
      const source = sourceFor(member.id), target = source?.document;
      const live = editableMember(source);
      if (!selectionIsCurrent() || !live || target.uri.toString() !== request.uri || target.version !== request.version ||
          live.owner !== request.owner || live.name !== request.member || live.kind !== request.kind)
        throw Error('The selected source changed. Select the call again to navigate.');
      const isCurrent = () => navigation === navigationRevision && selectionIsCurrent() && panel.active &&
        sourceFor(member.id) === source && target.version === request.version;
      if (!panel.active && !await waitForActivation()) return;
      if (!isCurrent()) return;
      const offset = rawSavedMethodOffset(target.getText(), live, request.offset);
      if (offset === undefined) throw Error('This position could not be matched to the saved JOX source.');
      if (!options.navigateSavedMethod) throw Error('Method navigation is unavailable for this source.');
      await options.navigateSavedMethod(request.action, { document: target, project: row.project,
        position: target.positionAt(offset), isCurrent });
    }
    async function editMember(member, edit, isCurrent) {
      const sourceBinding = sourceFor(member.id), target = sourceBinding?.document;
      const live = editableMember(sourceBinding);
      if (!isCurrent() || !live || target.uri.toString() !== edit.uri || target.version !== edit.version ||
          edit.owner !== live.owner ||
          edit.member !== live.name || edit.kind !== live.kind)
        throw Error('The selected member or source changed. Your draft was retained.');
      const { start, end, text } = edit;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
          end > live.text.length || typeof text !== 'string')
        throw Error('The member edit is outside the active source range.');
      const next = live.text.slice(0, start) + text + live.text.slice(end);
      if (next.length > 262144 || /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/u.test(next))
        throw Error('The replacement is too large or contains characters JOX cannot store.');
      const endings = target.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      const source = next.replace(/\r\n|\r|\n/g, endings);
      const replacement = live.sourceStyle === 'cdata' && !source.includes(']]>') ? '<![CDATA[' + source + ']]>' :
        source.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const change = new vscode.WorkspaceEdit();
      change.replace(target.uri, new vscode.Range(target.positionAt(live.sourceStart), target.positionAt(live.sourceEnd)), replacement);
      const state = stateFor(sourceBinding);
      if (state.activeEdit) throw Error('A member edit is still being applied.');
      const pending = { panel, version: target.version, offset: live.sourceStart, length: live.sourceEnd - live.sourceStart, replacement };
      state.activeEdit = pending;
      try {
        if (!await vscode.workspace.applyEdit(change)) throw Error('VS Code could not apply the member edit.');
        if (target.version === pending.version + 1)
          state.recentEdit = { version: target.version, member: { ...live, text: source,
            sourceStyle: replacement.startsWith('<![CDATA[') ? 'cdata' : 'escaped', sourceEnd: live.sourceStart + replacement.length } };
        if (currentSource() === sourceBinding) return memberPreview(member.id);
      } finally { state.activeEdit = undefined; }
    }
    function memberPreview(id) {
      const source = sourceFor(id);
      const entry = source || entryFor(id);
      if (!entry) return;
      const selected = entry.member;
      if (selected.workingOnly)
        return { available: true, readOnly: true, declarationOnly: true, owner: selected.owner, member: selected.name, kind: selected.kind,
          text: selected.name + ' · ' + selected.detail,
          reason: 'Read-only declaration from Working database. No saved JOX source is available.' };
      const editable = editableMember(source), target = source?.document;
      return { available: true, readOnly: !editable, owner: selected.owner, member: selected.name, kind: selected.kind,
        text: editable ? editable.text : selected.text.slice(0, 65536),
        lineEnding: target?.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
        canEditWithCopilot: !!editable && typeof options.suggestWithCopilot === 'function',
        canNavigate: !!editable && typeof options.navigateSavedMethod === 'function',
        ...(!editable ? { reason: 'Open Original Source to edit this declaration.' } : {}),
        uri: target?.uri.toString() || vscode.Uri.file(entry.origin.file).toString(), version: target?.version, dirty: target?.isDirty };
    }
    async function openMember(id, isCurrent) {
      const entry = entryFor(id);
      if (!entry || !isCurrent()) return;
      cancelNavigation();
      const file = entry.origin.file && vscode.Uri.file(entry.origin.file);
      let target;
      if (file && !entry.member.system && !entry.member.workingOnly) {
        try {
          target = entry.member.inherited ? await vscode.workspace.openTextDocument(file) : document;
        } catch (error) {
          if (!isCurrent() || !originIsCurrent(entry)) return;
          activeSource = undefined;
          return { ...memberPreview(id), reason: error.message };
        }
      }
      if (!isCurrent() || !originIsCurrent(entry)) return;
      activeSource = target && (!entry.member.inherited || target.uri.toString() === file.toString())
        ? { ...entry, document: target } : undefined;
      return memberPreview(id);
    }
    const selectedMember = row.saved.initialMember;
    delete row.saved.initialMember;
    view = shell.attach({ document, panel, row, selectedId: selectedMember?.id,
      initialIncludeInherited: selectedMember?.inherited || Boolean(!row.saved.snapshot.members.length &&
        (row.saved.snapshot.superclass || row.saved.loadHierarchy || workingHierarchy)), services: {
      currentDocument,
      openMember: (member, { isCurrent }) => openMember(member.id, isCurrent),
      canEditMember: member => Boolean(editableMember(sourceFor(member.id))),
      editMember,
      navigate: navigateMember,
      memberPreview: member => memberPreview(member.id),
      suggestWithCopilot: options.suggestWithCopilot,
      undo: () => { const target = currentDocument(); if (target) return vscode.commands.executeCommand('undo', target.uri); },
      redo: () => { const target = currentDocument(); if (target) return vscode.commands.executeCommand('redo', target.uri); },
      save: target => target?.save() ?? false,
      build: () => sourceAction('jadeNative.compileClass'),
      runTests: () => sourceAction('jadeNative.runLocalTests'),
      publish: () => { const target = currentDocument(); if (target) return vscode.commands.executeCommand('jadeNative.publishClass', target.uri); },
    } });
    let revision = 0, disposed = false;
    const reload = async () => {
      cancelNavigation();
      const current = ++revision;
      try {
        const { snapshot, query } = await resolveSavedSelection(row.project, row.saved.target, row.saved.cache,
          row.saved.workingCache, row.saved.loadHierarchy, row.saved.restoredOrigin);
        if (disposed || current !== revision) return;
        if (uri !== vscode.Uri.file(snapshot.file).toString()) throw Error('The saved JOX source moved.');
        row.saved.snapshot = snapshot;
        row.saved.loadHierarchy = query;
        resetSaved(row);
        await view.refresh();
        if (disposed || current !== revision) return;
        const id = view.state().selectedId;
        const isCurrent = () => !disposed && current === revision && view.state().selectedId === id;
        const preview = id && await openMember(id, isCurrent);
        if (preview && isCurrent()) await view.updateDocument(preview, id);
      } catch (error) {
        if (!disposed && current === revision) {
          row.saved.error = error;
          await view.refresh();
        }
      }
    };
    views.set(uri, { panel, view, row, reload, currentDocument });
    const saved = vscode.workspace.onDidSaveTextDocument?.(changed => {
      if (changed.uri.scheme === 'file' && (changed === currentDocument() || changed.uri.toString() === documentUri ||
          row.saved.watchers.has(changed.uri.fsPath)))
        return changeSaved(row);
    });
    const edited = vscode.workspace.onDidChangeTextDocument?.(({ document: changed, contentChanges }) => {
      if (disposed || currentDocument() !== changed) return;
      cancelNavigation();
      const activeEdit = savedDocumentStates.get(changed)?.activeEdit;
      if (activeEdit?.panel === panel && changed.version === activeEdit.version + 1 && contentChanges?.length === 1) {
        const [{ rangeOffset, rangeLength, text }] = contentChanges;
        if (rangeOffset === activeEdit.offset && rangeLength === activeEdit.length && text === activeEdit.replacement) return;
      }
      const id = view.state().selectedId, preview = id && memberPreview(id);
      if (preview) return view.updateDocument(preview, id);
    });
    panel.onDidDispose(() => {
      disposed = true;
      cancelNavigation();
      saved?.dispose();
      edited?.dispose();
      if (views.get(uri)?.view === view) views.delete(uri);
      view.dispose();
      trimSavedRows();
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
    dispose() { for (const { panel } of views.values()) panel.dispose(); views.clear(); for (const row of savedRows.values()) forgetSaved(row); savedRows.clear(); shell.dispose(); }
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
  async function openWorkingClass(project, target, { loadHierarchy, member } = {}) {
    if (workspace.project(project.folder) !== project) throw Error('The selected Working project changed.');
    const row = await getSavedRow(project, target, { loadHierarchy });
    return openSavedClassRow(row, member);
  }
  async function openCatalogueClass(input) {
    const entity = input?.entity;
    const schema = entity?.qualifiedName?.schema, name = entity?.qualifiedName?.type;
    if (input?.kind !== 'entity' || typeof input.generation !== 'string' || entity?.kind !== 'class' ||
        !identifier(schema) || !identifier(name) || entity.name !== name ||
        entity.flags?.system || entity.flags?.inherited)
      return open(input);
    // The catalogue marks its projections read-only independently of the original JOX file.
    const { project, generation } = input;
    const verifySelection = () => {
      if (workspace.project(project.folder) !== project || project.provider.binding().generation !== generation)
        throw Error('The source catalogue changed. Refresh Classes before opening this class.');
    };
    verifySelection();
    const row = await getSavedRow(project, { schema, name }, { exactCatalogue: true });
    verifySelection();
    return row ? openSavedClassRow(row, undefined, true) : open(input);
  }
  async function openSavedClassRow(row, member, openedFromSourceCatalogue = false) {
    let selection;
    if (member) {
      const match = (!member.id ? member : {});
      const page = await savedClassSnapshot(row, { includeInherited: member.inherited === true,
        selectedId: member.id, kind: match.kind, query: match.name }, file => vscode.Uri.file(file).toString(), workingHierarchy);
      selection = page.selected || page.items.find(item => item.kind === match.kind && item.name === match.name &&
        (match.ownerOid === undefined || item.ownerOid === undefined || item.ownerOid === match.ownerOid));
      if (!selection) throw Error('This member is no longer available in the saved JOX class.');
    }
    const uri = vscode.Uri.file(row.saved.snapshot.file), existing = views.get(row.file);
    if (existing) {
      if (existing.row !== row)
        throw Error('This saved JOX file is open for another class context. Close its Class Workspace before opening this Working class.');
      row.saved.openedFromSourceCatalogue = openedFromSourceCatalogue;
      existing.panel.reveal(existing.panel.viewColumn);
      await existing.reload();
      if (selection) await existing.view.select(selection.id, { includeInherited: selection.inherited });
      return { opened: true, reused: true, uri: row.file };
    }
    row.saved.initialMember = selection;
    row.saved.openedFromSourceCatalogue = openedFromSourceCatalogue;
    pending.set(row.file, row);
    try { await vscode.commands.executeCommand('vscode.openWith', uri, 'jade.classWorkspace', { preview: false }); }
    catch (error) { pending.delete(row.file); delete row.saved.initialMember; throw error; }
    return { opened: true, uri: row.file };
  }
  return { open, openCatalogueClass, openWorkingClass, browseWorkingClassMembers, bindWorkingHierarchy: resolver => { workingHierarchy = resolver; }, provider, activeDocument:uri=>{const view=[...views.values()].find(value=>value.panel.active),selected=view?.currentDocument();return !uri||uri.toString()===view?.row.file||uri.toString()===selected?.uri.toString()?selected:undefined;}, refresh: project => Promise.all([...views.values()].filter(value => !project || value.row.project === project).map(value => value.view.refresh())) };
}
module.exports = { createNativeClassWorkspaceModel, registerNativeClassWorkspaces };
