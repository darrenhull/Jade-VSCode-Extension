'use strict';
const { registerWorkspaces } = require('./jade-workspaces');
const {NativeSourceProvider}=require('./NativeSourceProvider');
const { listSavedJoxSchemas } = require('./selected-jox-class');
const {isDeepStrictEqual}=require('node:util');
const {confirmWorkingChanges}=require('./working-changes-review');

function createSemanticWorkspaceTransport(workspace, client) {
  let prepared, activeRequest, activeClient, scope;
  const projectFor = config => {
    const roots = config.workspaceRoots;
    const root = config.cwd || (roots?.length === 1 ? roots[0] : undefined);
    const folder = workspace.folders().find(value => value.uri.fsPath === root);
    if (!folder || config.sourceFormat !== 'jox') throw Error('Scratch Pad has no configured JOX project binding.');
    return workspace.project(folder);
  };
  return {
    client: {
      workingJadeGitCapability: (config) => projectFor(config).provider.client.workingJadeGitCapability(config),
      request(command, body, ...args) {
        if (command !== 'workspace.run') {
          if (command === 'cancel' && activeRequest?.id === body.operationId) {
            try { return activeClient.request(command, body, args[0], args[1], activeRequest.client); }
            catch (error) { return { promise: Promise.reject(error) }; }
          }
          if(command==='cancel')return{promise:Promise.reject(Error('The original Scratch request is no longer active.'))};
          return client.request(command, body, ...args);
        }
        const project = projectFor(body.config);
        scope?.validate();
        if (!prepared || prepared.project !== project || prepared.schema !== body.config.schema ||
            prepared.client !== scope?.client || prepared.client.client !== prepared.connection ||
            !prepared.stock && prepared.generation !== scope.provider.binding().generation)
          throw Error('Scratch Pad source selection changed before execution. Retry the operation.');
        if (body.applySavedWorkingChanges) {
          if (!prepared.stock || prepared.workingIdentity !== body.expectedWorkingIdentity)
            throw Error('The reviewed Scratch Pad Working target changed. Run the Scratch Pad again.');
          workspace.assertWorkingApplySourcesClean(project);
        }
        const { cwd, ...config } = body.config;
        const execution = prepared.stock
          ? { config: prepared.config, stockWorkingScratch: true, expectedWorkingIdentity: prepared.workingIdentity }
          : { config, sourceSnapshot: prepared.sourceSnapshot, semanticSelection: { entityIds: [prepared.entityId] } };
        activeClient=prepared.client;
        activeRequest = activeClient.request(command, { ...body, ...execution, cwd: project.folder.uri.fsPath, code: body.sourceText },
          args[0], args[1], prepared.connection);
        return activeRequest;
      }
    },
    async beforeOperation() {
      if (workspace.executing) throw Error('Another Jade Working operation is running.');
      workspace.executing = true;
      try { await workspace.beforeOperation?.(); }
      catch (error) { workspace.releaseExecution(); throw error; }
    },
    async afterOperation() {
      const owned=scope;scope=undefined;prepared=undefined;activeRequest=undefined;activeClient=undefined;
      const failures=[];
      try{await owned?.provider?.closeProject();}catch(error){failures.push(error);}
      try{await owned?.client.dispose();}catch(error){failures.push(error);}
      workspace.releaseExecution();
      if(failures.length)throw new AggregateError(failures,'Scratch cleanup failed: '+failures.map(error=>error.message).join('; '));
    },
    async prepareSource(config, progress, token) {
      const project = projectFor(config);
      await workspace.saveDirty(project, token);
      await project.provider.sourceOperation;
      if(token?.isCancellationRequested)throw Object.assign(Error('Source operation cancelled.'),{cancelled:true});
      const configuration=structuredClone(project.provider.config),parent=project.provider.client;
      const validate=()=>{if(workspace.project(project.folder)!==project||project.provider.client!==parent||parent.disposed||!isDeepStrictEqual(project.provider.config,configuration))throw Error('Scratch Pad project configuration or source session changed before execution. Retry.');};
      validate();
      const owned=parent.fork();scope={client:owned,validate};
      const provider=new NativeSourceProvider({client:owned,config:{...configuration,schema:config.schema},projectRoot:project.folder.uri.fsPath,validateContext:validate});
      scope.provider=provider;
      if(provider.config.workingMode==='existing')for(const key of ['workingDatabaseDirectory','workingSeedDirectory','sourceDatabasePath'])delete provider.config[key];
      let capabilities = await provider.capability();
      const location=configuration=>provider.request('working.location',{cwd:project.folder.uri.fsPath,config:configuration,...(['git-first','existing'].includes(configuration.workingMode)?{checkoutOnly:true}:{})},token);
      const reviewed=await location(provider.config);
      if(typeof reviewed.working?.identity!=='string'||!reviewed.working.identity)throw Error('Scratch Pad native Working identity is missing. Retry.');
      const target=reviewed.working;
      if(typeof target.root!=='string'||!target.root||typeof target.installPath!=='string'||!target.installPath)throw Error('Scratch Pad native Working target is incomplete. Retry.');
      const targetMode=reviewed.workingMode||target.workingMode||configuration.workingMode;
      // Bind private generations by directory; direct Working remains bound by native identity.
      provider.config={...provider.config,...(targetMode==='existing'?{}:{workingDatabaseDirectory:target.root}),installPath:target.installPath,
        ...(['git-first','existing'].includes(targetMode)?{workingMode:targetMode}:{})};
      if (targetMode === 'existing') {
        for (const key of ['workingDatabaseDirectory','workingSeedDirectory','sourceDatabasePath']) delete provider.config[key];
        if (configuration.workingMode !== targetMode && reviewed.deploymentProvider === 'stock' && !capabilities.stockWorkingScratch) {
          // The initial probe did not have the mode resolved from jade.json.
          provider.probe = undefined;
          capabilities = await provider.capability();
        }
        if (reviewed.deploymentProvider !== 'bundled' && capabilities.stockWorkingScratch === true) {
          validate();
          prepared = { stock: true, project, schema: config.schema, workingIdentity: reviewed.working.identity,
            config: provider.config, client: owned, connection: provider.connection };
          progress?.('Using the reviewed stock Working target');
          return;
        }
      }
      const snapshot = await provider.prepare(token);
      if (!provider.flags.deploymentFromSavedSnapshot || !provider.flags.nativeScratch)
        throw Error('This Jade CLI does not yet support Scratch Pad execution from saved JOX source.');
      const page = await provider.query({ kind: 'schema', search: config.schema, offset: 0, limit: 100 }, token);
      const matches = page.items.filter(value => value.name === config.schema);
      if (matches.length !== 1) throw Error('The selected Scratch Pad schema was not resolved uniquely by the native provider.');
      const selected=await location(provider.config);validate();
      if(selected.working?.identity!==reviewed.working.identity)throw Error('Scratch Pad Working target changed while selecting the schema. Retry.');
      prepared = { project, schema: config.schema, entityId: matches[0].id, generation: snapshot.generation,
        client:owned, connection:provider.connection, sourceSnapshot: { provider: snapshot.provider, projectId: snapshot.projectId,
          generation: snapshot.generation, snapshotHash: snapshot.snapshotHash } };

    }
  };
}

async function listScratchSchemas(folder, config, workingSchemaChoices) {
  const [saved, working] = await Promise.allSettled([
    listSavedJoxSchemas(folder.uri.fsPath, config),
    Promise.resolve().then(() => workingSchemaChoices?.(folder))
  ]);
  const workingNames = working.status === 'fulfilled' ? working.value || [] : [];
  if (saved.status === 'rejected' && !workingNames.length) throw saved.reason;
  return [...new Set([...(saved.status === 'fulfilled' ? saved.value : []), ...workingNames])]
    .sort((a, b) => a.localeCompare(b));
}
function registerNativeSourceWorkspaces(vscode, context, workspace, client, workingSchemaChoices) {
  const transport = createSemanticWorkspaceTransport(workspace, client);
  return registerWorkspaces(vscode, context, { ...transport,
    reviewWorkingChanges: proposal => confirmWorkingChanges(vscode, proposal),
    configFor: (_document, scope) => ({ ...workspace.project(scope.folder).provider.config, cwd: scope.folder.uri.fsPath }),
    schemaChoices: scope => {
      const project = workspace.project(scope.folder);
      return listScratchSchemas(scope.folder, project.provider.config, workingSchemaChoices);
    }
  });
}
module.exports = { createSemanticWorkspaceTransport, listScratchSchemas, registerNativeSourceWorkspaces };
