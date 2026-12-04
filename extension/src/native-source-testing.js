'use strict';
const path=require('node:path');
const { createSavedClassCache, listSavedJoxTests } = require('./selected-jox-class');
const {diagnosticLines,diagnosticLocation,workingCompilerErrorLines}=require('./compiler-diagnostic-presentation');
const { confirmWorkingChanges } = require('./working-changes-review');
const { registerTestProfileView } = require('./test-profile');
function registerNativeSourceTesting(vscode, context, workspace, { reportDiagnostic = () => {}, openProfileMethod } = {}) {
  if (!vscode.tests) return {};
  const controller = vscode.tests.createTestController('jadeNative.tests', 'Jade Local Tests');
  const details = new WeakMap(), cold = new WeakMap(), bindings = new WeakMap(), caches = new WeakMap();
  const restorations = new Map();
  const output = vscode.window.createOutputChannel('Jade Tests');
  context.subscriptions.push(controller, output);
  const profileView = registerTestProfileView(vscode, context, openProfileMethod);
  function folderIdForTest(id) {
    if (typeof id !== 'string') return;
    try {
      const key = JSON.parse(id);
      if (Array.isArray(key) && key.length === 4 && key.every(part => typeof part === 'string' && part)) return key[0];
    } catch { /* Container IDs are not qualified test identities. */ }
  }
  const findItem = id => controller.items.get(folderIdForTest(id) || '')?.children.get(id);
  async function restoreItem(id) {
    const folderId = folderIdForTest(id);
    if (!folderId || controller.items.get(folderId)) return findItem(id);
    const folder = workspace.folders().find(folder => folder.uri.toString() === folderId);
    if (!folder) return;
    let pending = restorations.get(folderId);
    if (!pending) {
      pending = discover({ project: workspace.project(folder), prepare: false, reload: false })
        .finally(() => restorations.delete(folderId));
      restorations.set(folderId, pending);
    }
    await pending;
    return findItem(id);
  }
  const testWorkspace = require('./test-workspace').registerTestWorkspace(vscode, context, {
    findItem, restoreItem, details: item => details.get(item), run: item => run({ include: [item] })
  });
  const updateResult = (item, status, message) => testWorkspace.update(item, { status, message });
  const openFolderIds = () => new Set(workspace.folders().map(folder => folder.uri.toString()));
  if (vscode.workspace.onDidChangeWorkspaceFolders) context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
    const open = openFolderIds();
    controller.items.forEach(root => { if (!open.has(root.id)) controller.items.delete(root.id); });
    testWorkspace.prune();
  }));
  if (workspace.onDidInvalidateSource) context.subscriptions.push(workspace.onDidInvalidateSource(project => {
    const id = project.folder.uri.toString(), root = controller.items.get(id);
    root?.children.forEach(item => details.delete(item));
    controller.items.delete(id);
    testWorkspace.prune();
  }));
  async function discover({ project: selectedProject, prepare = true, reload = true, token } = {}) {
    const checkCancellation = () => {
      if (token?.isCancellationRequested) throw Object.assign(Error('Jade test discovery cancelled.'), { cancelled: true });
    };
    const roots = [];
    const folders = workspace.folders();
    for (const folder of selectedProject ? folders.filter(folder => folder.uri.toString() === selectedProject.folder.uri.toString()) : folders) {
      checkCancellation();
      const selected = workspace.project(folder);
      if (selectedProject && selected !== selectedProject) continue;
      const project = prepare ? await workspace.ensurePrepared(folder, token) : selected;
      checkCancellation();
      const snapshot = project.provider.snapshot;
      const existing = controller.items.get(folder.uri.toString());
      const bound = bindings.get(existing);
      if (!reload && bound?.project === project && bound.snapshot === snapshot) {
        roots.push(existing);
        continue;
      }
      const root = controller.createTestItem(folder.uri.toString(), folder.name);
      roots.push(root);
      bindings.set(root, {project,snapshot});
      const schemas = vscode.workspace.getConfiguration?.('jadeNative', folder.uri)?.get('testDiscoverySchemas', []) || [];
      const add = entity => {
        if (!entity.testIdentity?.schema || !entity.testIdentity.class || !entity.testIdentity.method)
          throw Error('The source provider returned an incomplete test identity.');
        if (schemas.length && !schemas.includes(entity.testIdentity.schema)) return;
        const id = JSON.stringify([folder.uri.toString(), entity.testIdentity.schema, entity.testIdentity.class, entity.testIdentity.method]);
        const item = controller.createTestItem(id, entity.qualifiedName
          ? [entity.qualifiedName.schema, entity.qualifiedName.type, entity.qualifiedName.member].filter(Boolean).join('::') : entity.name,
          testWorkspace.uri(id, entity.testIdentity.method));
        details.set(item, { project, entity });
        root.children.add(item);
      };
      if (!prepare && (!snapshot || project.semanticPreparation)) {
        let cache = caches.get(project);
        if (!cache) { cache = createSavedClassCache(); caches.set(project, cache); }
        try {
          const saved = await listSavedJoxTests(folder.uri.fsPath, project.provider.config, {
            schemas, cache, token, onWarning: message => output.appendLine(message)
          });
          for (const test of saved) add(test);
          if (!saved.length) root.description = 'No saved tests found';
          continue;
        } catch (error) {
          checkCancellation();
          output.appendLine('Could not list saved tests: ' + error.message);
        }
      }
      if (!snapshot || project.semanticPreparation) {
        root.description = 'Run to discover saved tests';
        cold.set(root, project);
        continue;
      }
      let offset = 0;
      do {
        checkCancellation();
        const page = await project.provider.query({ kind: 'test', offset, limit: 100 }, token);
        checkCancellation();
        for (const entity of page.items) add(entity);
        offset = page.nextOffset;
      } while (offset !== null);
    }
    checkCancellation();
    const open = openFolderIds(), current = roots.filter(root => {
      const {project,snapshot} = bindings.get(root);
      return open.has(root.id) && workspace.project(project.folder) === project && project.provider.snapshot === snapshot;
    });
    if (selectedProject) current.forEach(root => controller.items.add(root)); else controller.items.replace(current);
    testWorkspace.prune();
    return current[0];
  }
  let refreshing = Promise.resolve();
  const refreshProject = project => {
    const operation = refreshing.then(() => discover({ project, prepare: false }));
    refreshing = operation.catch(() => {});
    return operation;
  };
  const refreshTests = () => discover({ prepare: false });
  controller.resolveHandler = item => {
    if (!item) return discover({ prepare: false, reload: false });
    const project = bindings.get(item)?.project;
    if (project) return discover({ project, prepare: false, reload: false });
  };
  controller.refreshHandler = refreshTests;
  const leaves = request => {
    const selected = new Map(), excluded = new Set((request.exclude || []).map(item => item.id));
    const open = openFolderIds();
    const visit = item => { if (excluded.has(item.id)) return; if (details.has(item)) {
      if (open.has(details.get(item).project.folder.uri.toString())) selected.set(item.id, item);
    } else item.children.forEach(visit); };
    if (request.include) request.include.forEach(visit); else controller.items.forEach(visit);
    return [...selected.values()];
  };
  const testKey = ({ schema, class: owner, method }) => JSON.stringify([schema, owner, method]);
  let running = false;
  async function run(request, token, profileSelectedTest = false) {
    if (running) throw Error('A Jade test operation is already running.');
    running = true;
    const run = controller.createTestRun(request, profileSelectedTest ? 'Profile This Test' : undefined);
    token ||= run.token;
    const reported = new Set(), qualifiedOutcomes = new Map(), completed = new Set();
    const report = (project, result) => {
      if(reported.has(result))return;
      reported.add(result);reportDiagnostic(project,result);
      for(const entry of Array.isArray(result.report?.diagnostics)?result.report.diagnostics:[]) {
        if(!entry||typeof entry!=='object')continue;
        for(const line of diagnosticLines(entry)){run.appendOutput(line+'\r\n');output.appendLine(line);}
      }
      for(const line of workingCompilerErrorLines(result.report)){run.appendOutput(line.replace(/\r?\n/g,'\r\n')+'\r\n');output.appendLine(line);}
    };
    const publishOutcome = (project, item, outcome) => {
      if (completed.has(item)) return;
      completed.add(item);
      updateResult(item, outcome.status, outcome.message);
      if (outcome.status === 'passed') run.passed(item);
      else if (outcome.status === 'skipped') run.skipped(item);
      else {
        const message = new vscode.TestMessage(outcome.message || 'Native Jade test failed.');
        const location = diagnosticLocation(outcome);
        if (location && (path.isAbsolute(location.source) || project.provider.projectRoot)) {
          const source = path.isAbsolute(location.source) ? location.source : path.resolve(project.provider.projectRoot, location.source);
          const line = location.line - 1, column = location.column - 1;
          message.location = new vscode.Location(vscode.Uri.file(source), new vscode.Range(line, column, line, column));
        }
        run.failed(item, message);
      }
    };
    const requested = request.include ? [...request.include] : [];
    if (!request.include) controller.items.forEach(item => requested.push(item));
    const active = openFolderIds(), excluded = new Set((request.exclude || []).map(item => item.id));
    const resolved = [];
    for (const item of requested) {
      if (excluded.has(item.id)) continue;
      const project = cold.get(item);
      if (!project) { resolved.push(item); continue; }
      if (!active.has(item.id) || token?.isCancellationRequested) continue;
      try {
        const root = await discover({ project, token });
        if (root && !cold.has(root)) resolved.push(root);
      } catch (error) {
        if (token?.isCancellationRequested) run.skipped(item);
        else run.errored(item, new vscode.TestMessage(error.message));
      }
    }
    const selected = leaves({ ...request, include: resolved });
    let lastResult;
    selected.forEach(item => { run.enqueued(item); updateResult(item, 'queued'); });
    const groups = new Map();
    for (const item of selected) {
      const { project, entity } = details.get(item), identity = entity.testIdentity;
      const key = JSON.stringify([project.folder.uri.toString(), identity.schema, identity.class]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    try {
      const projects = new Map();
      for (const items of groups.values()) {
        const { project } = details.get(items[0]);
        if (!projects.has(project)) projects.set(project, []);
        projects.get(project).push(items);
      }
      for (const [project, batches] of projects) {
        if (token?.isCancellationRequested) {
          batches.flat().forEach(item => { run.skipped(item); updateResult(item, 'cancelled'); });
          if (profileSelectedTest) lastResult = { passed: false, code: 130, cancelled: true };
          continue;
        }
        const projectItems = new Map();
        for (const item of batches.flat()) {
          projectItems.set(testKey(details.get(item).entity.testIdentity), item);
          run.started(item);
          updateResult(item, 'running');
        }
        let results;
        try {
          results = await workspace.executeBatch(project, 'test', batches.map(items => {
            const identity = details.get(items[0]).entity.testIdentity;
            const entities = items.map(item => details.get(item).entity);
            const selection = entities.some(entity => entity.savedTest)
              ? { savedTestIdentities: entities.map(entity => entity.testIdentity) }
              : { entityIds: entities.map(entity => entity.id) };
            return { selection, testIdentities: entities.map(entity => entity.testIdentity),
              settings: { schema: identity.schema, methods: items.map(item => details.get(item).entity.testIdentity.method),
                ...(items.length === 1 ? { testIdentity: identity } : {}) } };
          }), {
            token,
            ...(profileSelectedTest ? { profileSelectedTest: true } : {}),
            ...(!profileSelectedTest ? { reviewWorkingChanges: proposal => confirmWorkingChanges(vscode, proposal) } : {}),
            output: text => {
              run.appendOutput(text.replace(/\r?\n/g, '\r\n'));
              output.append(text);
            },
            onTestOutcomes: outcomes => {
              for (const outcome of outcomes) {
                const item = projectItems.get(testKey(outcome));
                if (item) publishOutcome(project, item, outcome);
              }
            }
          });
        } catch (error) { results = batches.map(() => ({ error })); }
        for (let index = 0; index < batches.length; index++) {
          const items = batches[index], entry = results[index];
          if (entry?.error || !entry?.result) {
            const error = entry?.error || Error('Native test operation did not return a result.');
            const cancelled = error.cancelled === true || error.result?.cancelled === true;
            lastResult = error.result || { passed: false, code: cancelled ? 130 : 2, ...(cancelled ? { cancelled: true } : {}), report: { error: error.message } };
            report(project, lastResult);
            for (const item of items) if (!completed.has(item)) {
              if (cancelled) { run.skipped(item); updateResult(item, 'cancelled'); }
              else { run.errored(item, new vscode.TestMessage(error.message)); updateResult(item, 'errored', error.message); }
            }
            continue;
          }
          const result = lastResult = entry.result;
          report(project, result);
          if (entry.qualifiedBatch && !qualifiedOutcomes.has(result)) {
            qualifiedOutcomes.set(result, new Map((result.report?.results || []).map(outcome => [testKey(outcome), outcome])));
            if (result.report?.error) {
              const message = result.report.error.replace(/\r?\n/g, '\r\n');
              run.appendOutput(message + '\r\n');
              output.appendLine(result.report.error);
            }
          }
          for (const item of items) {
            if (completed.has(item)) continue;
            const identity = details.get(item).entity.testIdentity;
            const outcome = entry.qualifiedBatch ? qualifiedOutcomes.get(result).get(testKey(identity)) :
              result.report?.results?.find(value => value.method === identity.method &&
                (!value.schema || value.schema === identity.schema) && (!value.class || value.class === identity.class));
            if (result.cancelled && (!entry.qualifiedBatch || !outcome)) { run.skipped(item); updateResult(item, 'cancelled'); }
            else if (!outcome || !entry.qualifiedBatch && (!result.report?.tests_completed || !result.report?.cleanup_complete)) {
              const message = result.report?.error || 'Native test completion and cleanup were not confirmed.';
              run.errored(item, new vscode.TestMessage(message));
              updateResult(item, 'errored', message);
            }
            else publishOutcome(project, item, outcome);
          }
        }
      }
    } finally { run.end(); running = false; }
    return lastResult;
  }
  controller.createRunProfile('Run Jade tests locally', vscode.TestRunProfileKind.Run, run, true);
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.refreshTests', refreshTests),
    vscode.commands.registerCommand('jadeNative.profileSelectedTest', async (...items) => {
      const item = items.length === 1 && findItem(items[0]?.id), selected = item && details.get(item);
      if (!selected) return vscode.window.showWarningMessage('Choose one Jade test to profile.');
      if (running) return vscode.window.showWarningMessage('A Jade test operation is already running.');
      const { project, entity: { testIdentity } } = selected;
      const result = await run({ include: [item] }, undefined, true);
      profileView.show(project, testIdentity, result);
      return result;
    }),
    vscode.commands.registerCommand('jadeNative.runAllTestsInContainer', item => {
      const container = item && controller.items.get(item.id);
      if (!container || !bindings.has(container)) return;
      return run({ include: [container] });
    }));
  const runFile = async (uri, methods) => {
    const { project, document } = workspace.record(uri);
    const matching = () => {
      const selected = [];
      controller.items.forEach(root => root.children.forEach(item => {
        const value = details.get(item), entity = value?.entity;
        if (value?.project === project && (entity.id === document.entityId || entity.parentId === document.entityId) &&
            (!methods || (Array.isArray(methods) ? methods : [methods]).includes(entity.testIdentity.method))) selected.push(item);
      }));
      return selected;
    };
    let selected = matching();
    if (!selected.length) { await discover({ project }); selected = matching(); }
    if (!selected.length) throw Error('No runnable native tests were found for the selected source.');
    return run({ include: selected });
  };
  return { controller, discover, refreshProject, run, runFile };
}
module.exports = { registerNativeSourceTesting };
