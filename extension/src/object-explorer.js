"use strict";
const path = require("node:path"),
  fs = require("node:fs"),
  crypto = require("node:crypto");
const { InspectionSession } = require("./object-session"),
  { CliInspectionTransport } = require("./CliInspectionTransport");
const { validateObjectIdentity } = require("./NativeObjectIdentity");
const { InspectionHistory } = require("./inspection-history");
const { fieldText } = require("../media/object-page");
const { NativeClassCatalogue } = require("./NativeClassCatalogue");
const { pickClass } = require("./class-browser-ui");
const { registerClassCatalogue } = require("./class-catalogue");
const { readInspectionCredentials, storeInspectionCredentials, deleteInspectionCredentials } = require("./inspection-credentials");
function registerObjectExplorer(vscode, context, services) {
  const events = new vscode.EventEmitter(),
    catalogueEvents = new vscode.EventEmitter(),
    output = vscode.window.createOutputChannel("Jade Objects"),
    panels = new Set(),
    pages = new Map(),
    instanceCatalogues = new Map(),
    pageLoads = new Map(),
    pageConsumers = new WeakMap(),
    treeConsumer = {},
    classVersions = new Map(),
    classOffsets = new Map(),
    catalogClassPages = new Map(),
    workingReadPages = new WeakMap(),
    schemaNodes = new Map(),
    visibleInspectionViews = new Set(),
    automaticAttempts = new Set();
  let catalog,
    classBrowser,
    classCatalogue,
    currentConfig,
    currentTarget,
    status,
    lock = false,
    lockOwner,
    showSystem = false,
    subclasses = false,
    disposed = false,
    catalogVersion = 0,
    catalogRequest,
    pageVersion = 0,
    signInPromise,
    forgetSignInPromise,
    pendingUnpinnedRead,
    inspectionScope,
    connectionOperation,
    automaticPending,
    automaticDisabled = false,
    automaticError,
    browseVersion = 0,
    inspectionTransitions = Promise.resolve();
  // Target, project and connection changes share one lane; callers retain request ownership across awaits.
  function serializeInspectionTransition(operation) {
    const pending = inspectionTransitions.then(operation);
    inspectionTransitions = pending.catch(() => {});
    return pending;
  }
  const setLock = async (value) => {
    lock = value;
    await vscode.commands.executeCommand(
      "setContext",
      "jadeNative.inspecting",
      value,
    );
  };
  async function setupStep(show) {
    const operation = connectionOperation, signal = operation?.controller.signal;
    const cancelled = () => Error("Inspection connection cancelled.");
    if (disposed || signal?.aborted) throw cancelled();
    let onAbort;
    try {
      const prompt = show();
      const selected = signal
        ? await Promise.race([prompt, new Promise((_, reject) => {
            onAbort = () => reject(cancelled());
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) onAbort();
          })])
        : await prompt;
      if (disposed || signal?.aborted || connectionOperation !== operation) throw cancelled();
      return selected;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  const setupInformation = (message, ...actions) => setupStep(() => vscode.window.showInformationMessage(message, ...actions));
  function selectedInspectionFolder(scope) {
    const uri = vscode.Uri.file(scope);
    if (!vscode.workspace.getWorkspaceFolder(uri))
      throw Error('The selected inspection workspace is no longer open. Open it before using this inspection connection.');
    return { name: path.basename(scope), uri };
  }
  async function configuration() {
    if (inspectionScope) return configured(undefined, selectedInspectionFolder(inspectionScope));
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.length) {
      const selected = await setupInformation(
        "Create a new folder or open an existing folder for your Jade source. Then run Jade: Detect Runtime Settings and browse to your Jade installation folder.",
        "Create or Open Folder",
      );
      if (selected === "Create or Open Folder")
        await setupStep(() => vscode.commands.executeCommand("workbench.action.files.openFolder"));
      throw Error("Inspection connection cancelled.");
    }
    let doc = vscode.window.activeTextEditor?.document;
    if (doc?.uri.scheme !== "file" || !/.cls$/i.test(doc.uri.fsPath) || !vscode.workspace.getWorkspaceFolder(doc.uri)) {
      const active = doc?.uri && (services.workspaceFolder?.(doc.uri) || vscode.workspace.getWorkspaceFolder(doc.uri));
      const folder =
        active ||
        (folders.length === 1
          ? folders[0]
          : (
              await vscode.window.showQuickPick(
                folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
                { title: "Choose Jade workspace folder" },
                connectionOperation?.cancellation.token,
              )
            )?.folder);
      if (!folder)
        throw Error("Inspection connection cancelled.");
      return configured(undefined, folder);
    }
    return configured(doc, vscode.workspace.getWorkspaceFolder(doc.uri));
  }
  async function configured(document, folder) {
    try {
      return await services.config(document, folder);
    } catch (error) {
      if (error.code !== "JADE_RUNTIME_NOT_CONFIGURED") throw error;
      const selected = await setupInformation(
        "Browse to your Jade installation folder to set up this source workspace. The installation folder contains bin/jom.dll; it is separate from your source folder.",
        "Detect Runtime Settings",
      );
      if (selected === "Detect Runtime Settings")
        await vscode.commands.executeCommand("jadeNative.discover", folder?.uri, connectionOperation?.cancellation.token);
      throw Error("Inspection connection cancelled.");
    }
  }
  const session = new InspectionSession({
    connect: async (selection) => {
      const generation = session.generation, operation = connectionOperation, owner = {};
      const ownsSignOn = () => generation === session.generation && selection === session.target &&
        operation === connectionOperation && !disposed && !operation?.controller.signal.aborted;
      if (services.isBusy()) throw Error('Another Jade operation is running. Wait for it to finish before connecting Object Explorer.');
      const config = operation?.automatic?.config || await configuration();
      if (!ownsSignOn()) throw Error('Inspection connection was cancelled.');
      if (services.isBusy()) throw Error('Another Jade operation started while selecting database settings.');
      if (operation) operation.config = config;
      const identity = inspectionIdentity(config);
      let authentication = operation?.automatic ? operation.automatic.authentication :
        operation?.forceSignIn ? undefined : await readInspectionCredentials(context.secrets, identity.secretKey);
      const enteredCredentials = authentication === undefined;
      if (operation) operation.usedSavedSignIn = !operation.automatic && !enteredCredentials;
      if (authentication === undefined) {
        operation?.report('Inspection sign-on — enter application inspection credentials or leave the user name empty…');
        authentication = await inspectionCredentials(generation, selection);
      }
      if (!ownsSignOn()) throw Error('Inspection sign-on cancelled.');
      if (services.isBusy()) throw Error('Another Jade operation started during inspection sign-on.');
      const connectionConfig = { ...config };
      delete connectionConfig.user;
      delete connectionConfig.password;
      Object.assign(connectionConfig, config.sourceFormat === 'jox' ? {user:'',password:'',...authentication} : authentication);
      operation?.report(selection === 'working' ? 'Preparing Working…' : 'Opening Source…');
      const target = await services.inspectionTarget(
        { ...connectionConfig, ...(operation ? { signal: operation.controller.signal } : {}) },
        selection,
        text => {
          if (!disposed) output.append(text);
          operation?.report(text);
        },
      );
      if (!ownsSignOn()) throw Error('Inspection connection was cancelled.');
      if (services.isBusy()) throw Error('Another Jade operation started while resolving the database target.');
      operation?.report('Connecting the native read-only session and loading classes…');
      lockOwner = owner;
      await setLock(true);
      let client;
      try {
        if (!ownsSignOn() || lockOwner !== owner) throw Error('Inspection connection was cancelled.');
        currentConfig = { ...config };
        if(config.cwd)inspectionScope=config.cwd;
        delete currentConfig.user;
        delete currentConfig.password;
        currentTarget = { ...target, selection };
        delete currentTarget.user;
        delete currentTarget.password;
        refreshDescription();
        const options = {
          config: { ...connectionConfig, readOnly: true },
          target: selection,
          catalogArgs: { includeSystem: showSystem, view:'schemas', offset:0, limit:1 },
        };
        client = services.createTransport
          ? services.createTransport(options)
          : new CliInspectionTransport(services.client, options);
        const nativeReady = client.ready;
        client.ready = Promise.resolve(nativeReady).then(async body => {
          if (!ownsSignOn()) throw Error('Inspection sign-on cancelled.');
          if (enteredCredentials) await storeInspectionCredentials(context.secrets, identity.secretKey, authentication);
          if (!ownsSignOn()) throw Error('Inspection sign-on cancelled.');
          return body;
        });
        client.on('output', text => { if (!disposed) output.append(text); operation?.report(text); });
        client.on('failure', error => { if (!disposed) output.appendLine(error.message); });
        client.once('close', () => {
          if (lockOwner === owner) {
            lockOwner = undefined;
            void setLock(false);
          }
        });
        return client;
      } catch (error) {
        if (lockOwner === owner) {
          lockOwner = undefined;
          await setLock(false);
        }
        throw error;
      }
    },
  });
  function refreshDescription() {
    if (disposed) return;
    const state = connectionOperation ? (connectionOperation.cancelling ? 'Cancelling' : 'Connecting') : 'Read-only';
    if (status) status.text = (connectionOperation ? "$(loading~spin)" : "$(database)") + " Jade Inspect: " + (session.target === "working" ? "Working" : "Source") + " · " + state;
    if (!view) return;
    const label =
      session.target === "working" ? "Working database" : "Source database";
    view.description = label + " · " + state;
    if (connectionOperation) {
      view.message = connectionOperation.message || 'Connecting…';
      return;
    }
    view.message =
      (currentTarget?.selection === session.target
        ? currentTarget.databasePath
        : "Select database settings when connecting") +
      "\n" +
      (session.client
        ? "Connected. Compatible tools reuse the native connection."
        : "Disconnected" + (automaticError ? "\n" + automaticError : ""));
  }
  function invalidate() {
    catalogVersion++;
    catalogRequest = undefined;
    pageVersion++;
    pageLoads.clear();
    classVersions.clear();
    catalog = undefined;
    classBrowser = undefined;
    classCatalogue?.invalidate();
    classOffsets.clear();
    catalogClassPages.clear();
    schemaNodes.clear();
    pages.clear();
    for (const record of instanceCatalogues.values()) void record.controller.update().catch(() => {});
    events.fire();
    catalogueEvents.fire();
    refreshDescription();
    for (const record of panels) {
      record.cursor = undefined;
      void record.panel.webview.postMessage({
        command: "disconnected",
        target: record.connection?.target,
        connection: record.connection,
        object: record.object,
        message:
          "Disconnected · Last retrieved values are retained. Reconnect explicitly and reopen this object to resume inspection.",
      });
    }
  }
  async function releaseNativeCursor(cursor, generation = session.generation) {
    if (!cursor || !session.client || generation !== session.generation) return;
    try {
      await session.request("release", { cursor });
    } catch {}
  }
  async function resetPages() {
    pageVersion++;
    const generation = session.generation,
      previous = [...pages.values()];
    pages.clear();
    pageLoads.clear();
    classVersions.clear();
    for(const record of instanceCatalogues.values()) void record.controller.update().catch(()=>{});
    events.fire();
    await Promise.all(
      previous.map((page) => releaseNativeCursor(page.cursor, generation)),
    );
  }
  async function discardClassPage(oid) {
    classVersions.set(oid, (classVersions.get(oid) || 0) + 1);
    const previous = pages.get(oid);
    pages.delete(oid);
    pageLoads.delete(oid);
    await releaseNativeCursor(previous?.cursor);
    for(const record of instanceCatalogues.values()) if(record.generation===session.generation && record.oid===oid) void record.controller.update().catch(()=>{});
  }
  function loadCatalog(reloadEpoch = true, {offset=0, refresh=false} = {}) {
    const client=session.client,target=session.target,generation=session.generation,version=++catalogVersion;
    if(refresh){catalogClassPages.clear();classCatalogue?.invalidate();}
    const browser=refresh||!classBrowser?new NativeClassCatalogue(args=>session.request("catalog",{includeSystem:showSystem,...args}),{scope:classScope()}):classBrowser;
    const request=browser.directory({offset,limit:100,...(refresh?{refresh:true}:{})}).then(data=>{
      if(generation!==session.generation||client!==session.client)throw Error("Database changed or inspection was cancelled.");
      if(version!==catalogVersion)return catalogRequest;
      catalog=data;classBrowser=browser;
      if(refresh){classOffsets.clear();catalogClassPages.clear();schemaNodes.clear();}
      for(const schema of data.rows)schemaNodes.set(schema.name,{kind:"schema",name:schema.name,oid:schema.oid,
        id:JSON.stringify([classScope(),"schema",schema.name]),description:schema.total.toLocaleString("en-US")+" classes"});
      catalogueEvents.fire();
      if(classCatalogue?.panel)void classCatalogue.refresh().catch(error=>output.appendLine(error.message));
      return data;
    },error=>{
      if(error.code==='JADE_INSPECTION_EPOCH_CHANGED'&&client===session.client&&target===session.target&&!disposed){
        if(catalogRequest&&catalogRequest!==request)return catalogRequest;
        if(reloadEpoch)return loadCatalog(false);
      }
      if(version!==catalogVersion&&generation===session.generation)return catalogRequest;
      if(version===catalogVersion&&generation===session.generation)classCatalogue?.fail(error);
      throw error;
    });
    catalogRequest=request;return request;
  }
  function cancelPageConsumer(oid, owner) {
    const pending=pageLoads.get(oid),consumers=pending && pageConsumers.get(pending);
    if(!consumers)return;
    consumers.delete(owner);
    if(!consumers.size){classVersions.set(oid,(classVersions.get(oid)||0)+1);pageLoads.delete(oid);}
  }
  function classPage(row, next = false, owner = treeConsumer) {
    if(row.inspectionGeneration!==session.generation||row.catalogueSnapshot&&row.catalogueSnapshot!==classBrowser?.snapshotId)
      throw Error("Database class snapshot changed. Refresh and choose the class again.");
    if (pageLoads.has(row.oid)) { const pending=pageLoads.get(row.oid);pageConsumers.get(pending)?.add(owner);return pending; }
    const consumers=new Set([owner]);
    const generation = session.generation,
      version = pageVersion,
      classVersion = classVersions.get(row.oid) || 0,
      previous = pages.get(row.oid);
    if (next && !previous?.cursor) return Promise.resolve(previous);
    const request = session
      .request("instances", {
        classOid: row.oid,
        ...(next ? { cursor: previous.cursor } : {}),
        limit: 100,
        includeSubclasses: subclasses,
      })
      .then(async (page) => {
        if (
          consumers.size === 0 ||
          generation !== session.generation ||
          version !== pageVersion ||
          classVersion !== (classVersions.get(row.oid) || 0)
        ) {
          await releaseNativeCursor(page.cursor, generation);
          return;
        }
        const current = {
          ...page,
          number: next ? (previous.number || 1) + 1 : 1,
        };
        pages.set(row.oid, current);
        const record=instanceCatalogues.get(instanceCatalogueKey(row));
        if(record) { record.page=current; void record.controller.update().catch(error=>output.appendLine(error.message)); }
        return current;
      })
      .finally(() => {
        if (pageLoads.get(row.oid) === request) pageLoads.delete(row.oid);
      });
    pageConsumers.set(request,consumers);
    pageLoads.set(row.oid, request);
    return request;
  }
  session.on("change", () => {
    if (!session.client) invalidate();
    else {
      events.fire();
      refreshDescription();
    }
  });
  session.on("invalidated", invalidate);
  function connect({ forceSignIn = false, automatic } = {}) {
    if (connectionOperation) return connectionOperation.promise;
    const operation = {
      controller: new AbortController(),
      cancellation: new vscode.CancellationTokenSource(),
      target: session.target,
      report: () => {},
      forceSignIn,
      automatic,
    };
    automaticError = undefined;
    connectionOperation = operation;
    operation.promise = (async () => {
      await vscode.commands.executeCommand('setContext', 'jadeNative.connectingObjects', true);
      refreshDescription();
      events.fire();
      const perform = async (progress, cancellation) => {
        const started = Date.now();
        const elapsed = () => Math.floor((Date.now() - started) / 1000);
        operation.report = text => {
          if (disposed || connectionOperation !== operation || operation.controller.signal.aborted) return;
          const message = String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
          if (message) {
            operation.message = message.slice(0, 200);
            progress?.report({ message: operation.message + " · elapsed " + elapsed() + " s" });
            refreshDescription();
            events.fire();
          }
        };
        let lastLogged = 0;
        const heartbeat = setInterval(() => {
          if (disposed || connectionOperation !== operation) return;
          const seconds = elapsed();
          progress?.report({ message: (operation.message || 'Waiting for native connection…') + ' · elapsed ' + seconds + ' s' });
          if (seconds - lastLogged >= 15) {
            lastLogged = seconds;
            output.appendLine((operation.message || 'Waiting for native connection…') + ' · elapsed ' + seconds + ' s (still waiting; completion is not confirmed).');
          }
        }, 1000);
        heartbeat.unref?.();
        const subscription = cancellation?.onCancellationRequested(() => {
          void cancelConnection().catch(error => { if (!disposed) output.appendLine(error.message); });
        });
        try {
          if (operation.controller.signal.aborted) return { cancelled: true };
          operation.report(session.target === 'working'
            ? automatic ? 'Opening Existing Working read-only…' : 'Preparing Working. First use may require a Source backup and Working restore…'
            : 'Opening the native read-only Source connection…');
          return await connectOnce();
        } catch (error) {
          if (!operation.controller.signal.aborted) throw error;
          if (!disposed) output.appendLine('Inspection cancelled after the native operation finished: ' + error.message);
          return { cancelled: true };
        } finally { clearInterval(heartbeat); subscription?.dispose(); }
      };
      return automatic ? perform() : vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'Connecting to ' + (session.target === 'working' ? 'Working' : 'Source') + ' database',
        cancellable: true,
      }, perform);
    })().finally(async () => {
      operation.cancellation.dispose();
      if (connectionOperation !== operation) return;
      connectionOperation = undefined;
      await vscode.commands.executeCommand('setContext', 'jadeNative.connectingObjects', false);
      refreshDescription();
      events.fire();
    });
    return operation.promise;
  }
  function autoConnectWhenVisible() {
    const version = browseVersion;
    const eligible = () => !disposed && !automaticDisabled && visibleInspectionViews.size > 0 &&
      browseVersion === version && session.target === 'working' && !services.isBusy();
    if (!eligible() || session.client || connectionOperation) return;
    if (automaticPending?.version === version) return automaticPending.promise;
    const pending = (async () => {
      const folders = vscode.workspace.workspaceFolders || [];
      const sameFolder = folder => process.platform === 'win32'
        ? path.resolve(folder.uri.fsPath).toLowerCase() === path.resolve(inspectionScope).toLowerCase()
        : path.resolve(folder.uri.fsPath) === path.resolve(inspectionScope);
      const folder = inspectionScope ? folders.find(sameFolder) : folders.length === 1 ? folders[0] : undefined;
      if (!folder || folder.uri.scheme !== 'file') return;
      const config = await services.config(undefined, folder);
      if (!eligible() || session.client || connectionOperation ||
          config?.sourceFormat !== 'jox' || config.workingMode !== 'existing' || (config.server || 'singleUser') !== 'singleUser' ||
          !['installPath', 'databasePath', 'iniPath'].every(key => typeof config[key] === 'string' && config[key])) return;
      const automaticConfig = { ...config, cwd: config.cwd || folder.uri.fsPath };
      const key = inspectionIdentity(automaticConfig).secretKey;
      if (automaticAttempts.has(key)) return;
      const authentication = await readInspectionCredentials(context.secrets, key);
      if (!eligible() || session.client || connectionOperation ||
          !vscode.workspace.workspaceFolders?.some(open => open.uri.toString() === folder.uri.toString())) return;
      automaticAttempts.add(key);
      if (authentication === undefined) return;
      await connect({ automatic: { config: automaticConfig, authentication } });
    })().catch(error => {
      if (!eligible() || error.code === 'JADE_RUNTIME_NOT_CONFIGURED') return;
      automaticError = diagnostic(error);
      output.appendLine(error.message);
      refreshDescription();
    }).finally(() => {
      if (automaticPending?.promise === pending) automaticPending = undefined;
    });
    automaticPending = { version, promise: pending };
    return pending;
  }
  function watchInspectionView(tree) {
    const changed = ({ visible }) => {
      if (!visible) { visibleInspectionViews.delete(tree); return; }
      visibleInspectionViews.add(tree);
      return autoConnectWhenVisible();
    };
    const listener = tree.onDidChangeVisibility?.(changed);
    if (tree.visible) queueMicrotask(() => changed({ visible: tree.visible }));
    return { dispose() { listener?.dispose(); visibleInspectionViews.delete(tree); } };
  }
  async function workingSchemaChoices(folder) {
    const binding = workingCatalogue(folder);
    const names = [];
    if (!binding) return names;
    let offset = 0;
    while (offset !== null) {
      const page = await binding.schemas(offset);
      if (!page || !binding.isCurrent()) return [];
      for (const row of page.rows) names.push(row.name);
      offset = page.next_offset;
    }
    return names;
  }
  async function cancelConnection() {
    const operation = connectionOperation;
    if (operation) operation.cancelling = true;
    operation?.report('Cancellation requested. Waiting for the current native step to finish safely…');
    operation?.cancellation.cancel();
    operation?.controller.abort();
    await session.disconnect();
    if (operation) await operation.promise;
  }
  function inspectionIdentity(config) {
    // Credential reuse/Forget must not depend on database or INI filesystem availability.
    const configuredPath = value => {
      const absolute = path.resolve(value);
      return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    };
    const scope = configuredPath(config.cwd || config.workspaceRoots[0]);
    const key = JSON.stringify([scope, configuredPath(config.installPath), configuredPath(config.databasePath),
      configuredPath(config.iniPath), config.server || 'singleUser', config.schema || 'RootSchema',
      config.application || 'RootSchemaApp', config.characterSet || 'auto']);
    return { scope, secretKey: 'jadeNative.inspectionSignIn.' + crypto.createHash('sha256').update(key).digest('hex') };
  }
  async function inspectionCredentials(generation, target) {
    const cancellationToken = connectionOperation?.cancellation.token;
    const changed = () => disposed || cancellationToken?.isCancellationRequested || generation !== session.generation || target !== session.target;
    const user = await setupStep(() => vscode.window.showInputBox({
      title: 'Jade inspection sign-on · ' + (target === 'working' ? 'Working' : 'Source'),
      prompt: 'Inspection user name. Leave blank for anonymous access.',
      placeHolder: 'Inspection user name (optional)',
      ignoreFocusOut: true,
    }, cancellationToken));
    if (user === undefined || changed()) throw Error('Inspection sign-on cancelled.');
    if (user === '') return {};
    const password = await setupStep(() => vscode.window.showInputBox({
      title: 'Jade inspection password · ' + (target === 'working' ? 'Working' : 'Source'),
      prompt: 'Password for ' + user + '. Leave blank if no password.',
      password: true,
      ignoreFocusOut: true,
    }, cancellationToken));
    if (password === undefined || changed()) throw Error('Inspection sign-on cancelled.');
    return { user, password };
  }
  async function connectOnce() {
    try { await session.connect(); }
    catch (error) {
      if (Number(error.code) === 1713 && connectionOperation?.usedSavedSignIn) {
        const config = connectionOperation?.config || currentConfig;
        if (config) {
          try { await deleteInspectionCredentials(context.secrets, inspectionIdentity(config).secretKey); }
          catch (storageError) { throw Object.assign(Error(error.message + ' ' + storageError.message), { code: error.code }); }
        }
      }
      throw error;
    }
    const loaded = await loadCatalog(true,{refresh:!!catalog});
    if (!loaded) throw Error("Inspection connection was cancelled.");
    if (session.target === 'working' && currentConfig) automaticAttempts.add(inspectionIdentity(currentConfig).secretKey);
    events.fire();
    refreshDescription();
    return {
      readOnly: true,
      selection: session.target,
      databasePath: currentTarget.databasePath,
      schemaCount: loaded.total,
      classCount: loaded.totalClasses,
    };
  }
  function entry(row, index) {
    return {
      kind: "object",
      name: row.label || row.className || row.oid,
      description: row.oid,
      oid: row.oid,
      className: row.className,
      schema: row.schema,
      id: session.generation + "::object::" + row.oid + "::" + index,
    };
  }
  function classScope() {
    return "database:" + session.target + ":" + (currentTarget?.databasePath || "").toLowerCase();
  }
  function classNode(row) {
    return { ...row, kind: "class", id: row.browserId, inspectionGeneration: session.generation,
      description: row.collection ? "Collection" : row.persistentAllowed === false ? "Transient class" : undefined };
  }
  async function catalogueClassPage(schema, offset) {
    if(!classBrowser)return;
    const browser=classBrowser,generation=session.generation,version=catalogVersion;
    const key=JSON.stringify([schema,offset]);
    let page=catalogClassPages.get(key);
    if(!page){
      try { page=await browser.page({schema,offset,limit:100}); }
      catch(error){if(browser!==classBrowser||generation!==session.generation||version!==catalogVersion)return;throw error;}
      if(browser!==classBrowser||generation!==session.generation||version!==catalogVersion)return;
      if(catalogClassPages.size>=8)catalogClassPages.delete(catalogClassPages.keys().next().value);
      catalogClassPages.set(key,page);
    }
    return page;
  }
  async function classChildren(schema) {
    const page=await catalogueClassPage(schema.name,classOffsets.get(schema.name)||0);
    if(!page) return [];
    schema.description=page.label;
    return [...page.items.map(classNode),{kind:"find",name:"Browse classes…",description:"Search all classes in "+schema.name,
      id:schema.id+"::find",command:"jadeNative.browseDatabaseClasses",args:[schema]},
      ...(page.hasPrevious?[{kind:"more",name:"Previous 100 classes…",id:schema.id+"::previous",
        command:"jadeNative.pageObjectClasses",args:[schema.name,page.previousOffset]}]:[]),
      ...(page.hasMore?[{kind:"more",name:"Next 100 classes…",id:schema.id+"::next",
        command:"jadeNative.pageObjectClasses",args:[schema.name,page.nextOffset]}]:[])];
  }
  async function hasWorkingConfiguration(folder) {
    // Resolve settings without the Connect flow, which can show sign-on prompts.
    let config;
    try { config = await services.config(undefined, folder); }
    catch (error) {
      if (error.code === "JADE_RUNTIME_NOT_CONFIGURED") return false;
      throw error;
    }
    if (!config?.installPath) return false;
    if (config.workingMode === "source-backed" || config.workingMode === "git-first")
      return !!config.workingDatabaseDirectory;
    return !!config.databasePath;
  }
  function workingCatalogue(folder) {
    const browser=classBrowser,client=session.client,generation=session.generation,version=catalogVersion;
    const project=currentConfig?.cwd || inspectionScope ||
      (currentConfig?.workspaceRoots?.length === 1 && currentConfig.workspaceRoots[0]);
    const key=value=>process.platform==="win32"?path.resolve(value).toLowerCase():path.resolve(value);
    const requested=key(folder.uri.fsPath);
    if (!browser || !client || session.target !== "working" || !project || key(project) !== requested) return;
    const isCurrent=()=>!disposed&&client===session.client&&browser===classBrowser&&
      generation===session.generation&&version===catalogVersion;
    let pages = workingReadPages.get(browser);
    if (!pages) workingReadPages.set(browser, pages = new Map());
    async function readPage(key, request) {
      let pending = pages.get(key);
      if (!pending) {
        pending = request();
        pages.set(key, pending);
      }
      try { return await pending; }
      catch (error) {
        if (pages.get(key) === pending) pages.delete(key);
        throw error;
      }
    }
    return {
      id: JSON.stringify([requested, generation, version, client.connectionEpoch, browser.snapshotId]),
      isCurrent,
      async schemas(offset) {
        if (!isCurrent()) return;
        try {
          const page=catalog?.offset===offset ? catalog : await readPage('schemas:' + offset, () => browser.directory({offset,limit:100}));
          if (isCurrent()) return page;
        } catch (error) { if (isCurrent()) throw error; }
      },
      classes: (schema,offset) => isCurrent() ? catalogueClassPage(schema,offset) : undefined,
      async searchClasses(schema, {query = "", offset = 0} = {}) {
        if (!schema) throw Error("Choose a Working schema to search its classes.");
        if (!isCurrent()) return;
        try {
          const page = query.trim() ? await browser.page({schema,query,offset,limit:100})
            : await catalogueClassPage(schema,offset);
          if (isCurrent()) return page;
        } catch (error) { if (isCurrent()) throw error; }
      },
      async findClass({schema, name}) {
        if (!isCurrent()) return;
        if (!schema || !name) throw Error("A schema-qualified Working class is required.");
        try {
          const row = await browser.find({schema, name});
          if (!isCurrent() || !row) return;
          if (row.schema !== schema || row.name !== name)
            throw Error("Native catalogue returned a different class identity.");
          return row;
        } catch (error) { if (isCurrent()) throw error; }
      },
      async hierarchy(selected, {ownerOid, kind, offset = 0, limit = 100} = {}) {
        const {oid, schema, name, catalogueSnapshot: snapshotId} = selected;
        if (!isCurrent() || !snapshotId || snapshotId !== browser.snapshotId)
          throw Error("The Working catalogue changed. Reopen the selected class to load its hierarchy.");
        if (validateObjectIdentity(oid) || !schema || !name || (ownerOid !== undefined && validateObjectIdentity(ownerOid)))
          throw Error("Native class hierarchy identity is unavailable.");
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
          throw Error("Invalid native hierarchy member page.");
        const pageKey = JSON.stringify([oid, schema, name, snapshotId, ownerOid ?? oid, kind, offset, limit]);
        const result = await readPage(pageKey, fetch);
        if (!isCurrent()) throw Error("The Working catalogue changed while loading the class hierarchy.");
        return result;
        async function fetch() {
          const unavailable = cause => Object.assign(Error(
            "Native class hierarchy capability is unavailable. Update the bundled Jade CLI.", {cause}),
            {code: "JADE_INSPECTION_HIERARCHY_UNAVAILABLE"});
          let result;
          try {
            result = await session.request("hierarchy", {oid, schema, name, snapshotId, offset, limit,
              ...(ownerOid !== undefined ? {ownerOid} : {}), ...(kind !== undefined ? {kind} : {})});
          } catch (error) {
            if (error.message === "Unsupported inspection command." || error.message === "Unsupported native operation: inspect.hierarchy")
              throw unavailable(error);
            throw error;
          }
          if (result?.hierarchyVersion !== 1 || result.readOnly !== true || !Array.isArray(result.classes))
            throw unavailable();
          if (!isCurrent() || result.snapshotId !== snapshotId)
            throw Error("The Working catalogue changed while loading the class hierarchy.");
          const {classes, members} = result;
          const leaf = classes[0], owner = classes.find(value => value?.oid === (ownerOid ?? oid));
          if (leaf?.oid !== oid || leaf.schema !== schema || leaf.name !== name || !owner)
            throw Error("Native class hierarchy returned a different class identity.");
          if (members?.ownerOid !== owner.oid || members.offset !== offset || members.limit !== limit ||
              !Number.isSafeInteger(members.total) || members.total < 0 || !Array.isArray(members.rows) ||
              members.rows.length > limit || members.rows.some(row => row?.ownerOid !== owner.oid) ||
              !(members.nextOffset === null || (members.rows.length > 0 &&
                  members.nextOffset === offset + members.rows.length && members.nextOffset < members.total)))
            throw Error("Invalid native hierarchy member page.");
          return result;
        }
      },
      refresh: () => isCurrent() ? loadCatalog(true,{refresh:true}) : undefined,
    };
  }
  async function revealClass(selected,generation=session.generation,isCurrent=()=>true){
    if(!isCurrent())return;
    const browser=classBrowser;
    if(generation!==session.generation||!session.client||!browser)throw Error("Database changed or inspection was cancelled.");
    if(selected.catalogueSnapshot&&selected.catalogueSnapshot!==browser.snapshotId)throw Error("Database class snapshot changed. Refresh and choose the class again.");
    const row=await browser.find(selected);
    if(!row)throw Error("Database class is no longer in this catalog.");
    if(selected.oid&&selected.oid!==row.oid)throw Error("Database class identity changed. Refresh and choose the class again.");
    if(browser!==classBrowser||generation!==session.generation||!isCurrent())return;
    let schema=schemaNodes.get(row.schema);
    if(!schema){
      const directory=await browser.directory({schema:row.schema,limit:1});
      const nativeSchema=directory.rows.find(item=>item.name===row.schema);
      if(!nativeSchema)throw Error("Database schema is no longer in this catalog.");
      await loadCatalog(true,{offset:Math.floor(nativeSchema.schemaOffset/100)*100});
      if(browser!==classBrowser||generation!==session.generation||!isCurrent())return;
      schema=schemaNodes.get(row.schema);
    }
    const offset=Math.floor(row.schemaOffset/100)*100;
    classOffsets.set(row.schema,offset);
    const children=await classChildren(schema),target=children.find(item=>item.kind==="class"&&item.oid===row.oid);
    if(browser!==classBrowser||generation!==session.generation||!isCurrent())return;
    if(!target)throw Error("Native class position changed; refresh required.");
    events.fire(schema);
    await view.reveal(schema,{select:false,focus:false,expand:true});
    if(browser!==classBrowser||generation!==session.generation||!isCurrent())return;
    await view.reveal(target,{select:true,focus:true,expand:false});
    return {schema:row.schema,name:row.name,offset,readOnly:true};
  }
  async function connectScopedTarget(requestedRoot, target, ownsTransition) {
    return serializeInspectionTransition(async () => {
      if (!ownsTransition()) return false;
      const activeConfig = connectionOperation?.config || currentConfig;
      const sameProject = activeConfig?.workspaceRoots?.some(root => path.resolve(root).toLowerCase() === requestedRoot.toLowerCase());
      if (connectionOperation && (!sameProject || connectionOperation.target !== target)) await cancelConnection();
      if (!ownsTransition()) return false;
      if (session.disconnecting || (session.client && (!sameProject || session.target !== target))) await session.disconnect();
      if (!ownsTransition()) return false;
      if (session.target !== target) await session.select(target);
      if (!ownsTransition()) return false;
      inspectionScope = requestedRoot;
      if (!session.client) {
        const connected = await connect();
        if (connected?.cancelled || !session.client) return false;
      }
      if (!ownsTransition()) return false;
      if (!classBrowser) await loadCatalog();
      return ownsTransition();
    });
  }
  async function connectWorkingProject(projectRoot, expected) {
    const requestedRoot = path.resolve(projectRoot);
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(requestedRoot));
    const equal = (a,b) => process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
    if (!folder || !equal(folder.uri.fsPath,requestedRoot)) throw Error("Choose an open project folder before preparing Working.");
    if (services.isBusy()) throw Error("Wait for the current Jade operation or cancel it first.");
    const version = ++browseVersion, ownsTransition = () => version === browseVersion && !disposed;
    const config = await configured(undefined,folder);
    for (const key of ["installPath","databasePath","iniPath","server","characterSet","workingDatabaseDirectory","workingDatabaseGeneration","storagePath","workspaceRoots","workingJadeGitPolicy"])
      if (expected && JSON.stringify(config[key]) !== JSON.stringify(expected[key])) throw Error("Jade targets changed after review. Run Set Up Project again.");
    if (!await connectScopedTarget(requestedRoot,"working",ownsTransition)) return {cancelled:true};
    return {selection:"working",readOnly:true,databasePath:currentTarget?.databasePath};
  }
  async function browseInstances(value) {
    if (!value || typeof value.schema !== "string" || typeof value.className !== "string" || typeof value.projectRoot !== "string")
      throw Error("Choose a workspace class with an explicit project and schema.");
    const version = ++browseVersion;
    const ownsTransition = () => version === browseVersion && !disposed;
    const requestedRoot = path.resolve(value.projectRoot);
    const unavailable = async error => {
      if (!ownsTransition()) return { cancelled: true };
      const reason = diagnostic(error);
      const selected = await vscode.window.showErrorMessage(reason, "Open Jade settings");
      if (!ownsTransition()) return { cancelled: true };
      if (selected === "Open Jade settings") await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:jade-local-tools.jade-native-runner-cpp-preview");
      return { available: false, reason, projectRoot: requestedRoot, target: session.target };
    };
    let config;
    try { config = await services.config(undefined, { name: path.basename(requestedRoot), uri: vscode.Uri.file(requestedRoot) }); }
    catch (error) { return unavailable(error); }
    let workingPath;
    try { workingPath = (await services.workingLocation(config)).databasePath; } catch { workingPath = "Unavailable · compile first to create a working database"; }
    if (!ownsTransition()) return { cancelled: true };
    const choices = [
      { label: "Working database", target: "working", description: value.schema + "::" + value.className,
        detail: workingPath },
      { label: "Source database", target: "source", description: value.schema + "::" + value.className,
        detail: config.databasePath },
    ];
    const choice = await vscode.window.showQuickPick(choices, {
      title: "Browse instances · " + value.schema + "::" + value.className,
      placeHolder: "Choose the database for " + requestedRoot + " · read-only",
    });
    if (version !== browseVersion || disposed || !choice || !["working", "source"].includes(choice.target)) return { cancelled: true };
    try {
      const connected = await connectScopedTarget(requestedRoot, choice.target, ownsTransition);
      if (!connected) return { cancelled: true };
    } catch (error) { return unavailable(error); }
    if (version !== browseVersion || disposed) return { cancelled: true };
    const row = await classBrowser.find({schema:value.schema,name:value.className});
    if (!row) {
      const message = value.schema + "::" + value.className + " is not installed in the selected " + choice.label + ". Local source remains available. Publish explicitly to add it, or choose another inspection database.";
      const configure = await vscode.window.showInformationMessage?.(message, "Choose database");
      if (!ownsTransition()) return { cancelled: true };
      if (configure === "Choose database") await vscode.commands.executeCommand("jadeNative.selectInspectionDatabase");
      return { available: false, reason: message, target: session.target, databasePath: currentTarget?.databasePath, projectRoot: requestedRoot };
    }
    const generation = session.generation;
    let revealed;
    try { revealed = await revealClass(row, generation, () => version === browseVersion && generation === session.generation && !disposed); }
    catch (error) { if (generation !== session.generation || version !== browseVersion || disposed) return { cancelled: true }; throw error; }
    if (!revealed || version !== browseVersion || generation !== session.generation || disposed) return { cancelled: true };
    const node = classNode(row);
    try {
      await classPage(node);
      if (!ownsTransition() || generation !== session.generation) return { cancelled: true };
      await view.reveal(node, { select: true, focus: true, expand: true });
    } catch (error) {
      if (!ownsTransition() || generation !== session.generation) return { cancelled: true };
      throw error;
    }
    if (!ownsTransition() || generation !== session.generation) return { cancelled: true };
    return { ...revealed, available: true, target: session.target, databasePath: currentTarget.databasePath, projectRoot: requestedRoot };
  }
  async function findClass(value) {
    if (!session.client) await connect();
    if (!classBrowser) await loadCatalog();
    const generation = session.generation;
    const selected = await pickClass(vscode, classBrowser, {
      schema: value?.kind === "schema" ? value.name : undefined,
      query: typeof value === "string" ? value : "", title: "Find database class",
    });
    if (selected) return revealClass(selected, generation);
  }
  const provider = {
    onDidChangeTreeData: events.event,
    getParent(row) {
      if (row.kind === "class") return schemaNodes.get(row.schema);
    },
    getTreeItem(row) {
      const expandable = ["schema", "class"].includes(row.kind),
        item = new vscode.TreeItem(
          row.name,
          expandable
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None,
        );
      item.id =
        row.id ||
        session.generation + "::" + row.kind + "::" + (row.oid || row.name);
      item.description = row.description;
      item.tooltip = row.tooltip || row.oid || row.description;
      item.iconPath = new vscode.ThemeIcon(
        {
          target: "database",
          connect: "plug",
          disconnect: "debug-disconnect",
          cancel: "close",
          schema: "database",
          class: "symbol-class",
          find: "search",
          object: "symbol-object",
          more: "ellipsis",
          error: "warning",
        }[row.kind] || "circle-outline",
      );
      if (row.command)
        item.command = {
          command: row.command,
          title: row.name,
          arguments: row.args || [],
        };
      if (row.kind === "object") {
        item.contextValue = "jadeObjectInstance";
        item.command = {
          command: "jadeNative.inspectObject",
          title: "Inspect Object",
          arguments: [row.oid],
        };
      }
      if (row.kind === "class") item.contextValue = "jadeObjectClass";
      if (row.kind === "schema") item.contextValue = "jadeObjectSchema";
      return item;
    },
    async getChildren(row) {
      try {
        if (!row) {
          const title =
              session.target === "working"
                ? "Working database"
                : "Source database",
            controls = [
              {
                kind: "target",
                name: title,
                description: "Read-only",
                tooltip: currentTarget?.databasePath,
                command: "jadeNative.selectInspectionDatabase",
              },
              ...(connectionOperation ? [{
                kind: 'cancel',
                name: connectionOperation.cancelling ? 'Cancelling connection…' : 'Cancel connection',
                command: connectionOperation.cancelling ? undefined : 'jadeNative.cancelObjectInspection',
              }] : [{
                kind: session.client ? "disconnect" : "connect",
                name: session.client ? "Disconnect" : "Connect to database",
                description: session.client
                  ? currentTarget?.databasePath
                  : undefined,
                command: session.client
                  ? "jadeNative.disconnectObjects"
                  : "jadeNative.connectObjects",
              }]),
            ];
          if (!session.client || !catalog) return controls;
          return [
            ...controls,
            ...catalog.rows
              .filter(
                (s) =>
                  showSystem || !["RootSchema", "JadeSchema"].includes(s.name),
              )
              .map((s) => schemaNodes.get(s.name)),
            ...(catalog.offset>0?[{kind:"more",name:"Previous 100 schemas…",id:"schemas::previous",command:"jadeNative.pageObjectSchemas",args:[Math.max(0,catalog.offset-100)]}]:[]),
            ...(catalog.next_offset!==null?[{kind:"more",name:"Next 100 schemas…",id:"schemas::next",command:"jadeNative.pageObjectSchemas",args:[catalog.next_offset]}]:[]),
          ];
        }
        if (row.kind === "schema") return await classChildren(row);
        if (row.kind === "class") {
          let page = pages.get(row.oid);
          if (!page) {
            page = await classPage(row);
          }
          if (!page) return [];
          return [
            ...(page.number > 1
              ? [
                  {
                    kind: "more",
                    name: "Return to first page",
                    command: "jadeNative.firstObjectInstances",
                    args: [row],
                    id: session.generation + "::first::" + row.oid,
                  },
                ]
              : []),
            ...page.items.map(entry),
            ...(page.hasMore
              ? [
                  {
                    kind: "more",
                    name: "Load next 100 instances…",
                    command: "jadeNative.moreObjectInstances",
                    args: [row],
                    id: session.generation + "::more::" + row.oid,
                  },
                ]
              : []),
            ...(!page.items.length
              ? [
                  {
                    kind: "empty",
                    name: "No persistent instances",
                    description:
                      row.description === "Transient class"
                        ? "Process-owned transients require a debugger session"
                        : undefined,
                  },
                ]
              : []),
          ];
        }
        return [];
      } catch (error) {
        output.appendLine(error.message);
        return [
          {
            kind: "error",
            name: policyDenied(error) ? "Sign in to retry inspection" : diagnostic(error),
            description: policyDenied(error) ? "Access denied" : undefined,
            command: policyDenied(error) ? "jadeNative.signInObjects" : "jadeNative.refreshObjects",
            id: JSON.stringify([session.generation, session.target, "inspection-error", row?.kind, row?.oid || row?.name || "catalogue"]),
            args: policyDenied(error) ? [inspectionActionContext()] : undefined,
            tooltip: policyDenied(error) ? String(error.message || error) + " Sign in with application inspection credentials to retry. The application may still deny access." : undefined,
          },
        ];
      }
    },
  };
  const view = vscode.window.createTreeView("jadeNative.objects", {
    treeDataProvider: provider,
    showCollapseAll: true,
  });
  classCatalogue = registerClassCatalogue(vscode, context, {
    scope: "database", label: "Database classes",
    refreshPage: async()=>{await resetPages();await connect();events.fire();},
    getPage: async (filter) => {
      if (!session.client) await connect();
      if (!catalog) await loadCatalog();
      const browser=classBrowser,generation=session.generation;
      if(filter.schema&&!browser.schemas.has(filter.schema))await browser.directory({schema:filter.schema,limit:1});
      const page=await browser.page(filter);
      if(browser!==classBrowser||generation!==session.generation)throw Error("Database changed or inspection was cancelled.");
      return {rows:page.items,page,schemas:[...browser.schemas.values()].map(row=>({name:row.name,total:row.total})),scope:classScope(),generation:session.generation,
        label: (session.target === "working" ? "Working database" : "Source database") +
          " · Read-only · " + currentTarget.databasePath };
    },
    openClass: (row, metadata) => {
      if (metadata.scope !== classScope()) throw Error("Database changed or inspection was cancelled.");
      return revealClass(row, metadata.generation);
    },
  });
  function instanceCatalogueKey(row) { return JSON.stringify([session.generation, row.schema, row.oid]); }
  async function filterInstances(row) {
    if (!row || row.kind !== 'class' || row.inspectionGeneration !== session.generation || !session.client) throw Error('Choose a class in the connected Database Objects view.');
    const generation=session.generation, key=instanceCatalogueKey(row);
    let record=instanceCatalogues.get(key);
    if (!record) {
      if(instanceCatalogues.size>=12) throw Error('Close an instance search tab before opening another (12 tabs maximum).');
      const page=pages.get(row.oid) || await classPage(row);
      if (!page || generation!==session.generation || disposed) return;
      const existing=instanceCatalogues.get(key);
      if(existing){await existing.controller.show();return existing.controller;}
      if(instanceCatalogues.size>=12){await discardClassPage(row.oid);throw Error('Close an instance search tab before opening another (12 tabs maximum).');}
      const connection={target:session.target,path:currentTarget?.databasePath};
      record={page,generation,oid:row.oid,closed:false};
      const connected=()=>!disposed && generation===session.generation && !!session.client;
      const active=()=>connected() && !record.closed;
      record.controller=registerClassCatalogue(vscode,context,{
        scope:'instances:'+key, label:row.schema+'::'+row.name+' · Instances',
        presentation:{instance:true,title:row.schema+'::'+row.name+' · Instances', intro:'Filter the current native page of up to 100 instances. Search Object ID, class or schema. First and Next load native pages; filtering does not scan the database or read object properties.', searchLabel:'Object ID, class or schema · current page',placeholder:'Filter current page'},
        getRows:()=>({scope:'instances:'+key,generation,
          label:row.schema+'::'+row.name+' · '+connection.target+' · '+connection.path+' · Read-only',
          rows:record.page.items.map(item=>({...item,schema:item.schema||row.schema,name:item.oid,className:item.className||row.name,searchText:item.className||row.name})),
          nativePaging:{number:record.page.number||1,hasMore:!!record.page.hasMore && pages.get(row.oid)===record.page,stale:!active(),cursorReleased:active() && pages.get(row.oid)!==record.page}}),
        nativePage:async next=>{ if(!active())return; if(!next)await discardClassPage(row.oid); if(!active())return; const page=await classPage(row,next,record); if(page&&active()){record.page=page;events.fire(row);} },
        refreshPage:async()=>{if(!active())return;await discardClassPage(row.oid);if(!active())return;const page=await classPage(row,false,record);if(page&&active()){record.page=page;events.fire(row);}},
        openClass:item=>{if(!active())throw Error('The instance snapshot is disconnected.');return inspect(item.oid);},
        onClose:()=>{
          record.closed=true;
          if(instanceCatalogues.get(key)===record)instanceCatalogues.delete(key);
          if(connected()){
            cancelPageConsumer(row.oid,record);
            const pending=pageLoads.get(row.oid);
            if(!pending && pages.get(row.oid)===record.page)void discardClassPage(row.oid).catch(()=>{});
          }
          record.page={items:[],number:1,hasMore:false};
        },
      });
      instanceCatalogues.set(key,record);
    }
    await record.controller.show();
    return record.controller;
  }
  if (view.onDidCollapseElement)
    context.subscriptions.push(
      view.onDidCollapseElement(({ element }) => {
        if (element.kind !== "class") return;
        void discardClassPage(element.oid);
      }),
    );
  refreshDescription();
  status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    45,
  );
  status.command = "jadeNative.selectInspectionDatabase";
  status.text = "$(database) Jade Inspect: Working · Read-only";
  status.tooltip = "Choose database for read-only Object Explorer";
  status.show();
  function inspectionActionContext() {
    return { target: session.target, generation: session.generation, version: browseVersion, scope: inspectionScope };
  }
  function matchesInspectionAction(context) {
    return !disposed && context.target === session.target && context.generation === session.generation && context.version === browseVersion && context.scope === inspectionScope;
  }
  function policyDenied(error) {
    return Number(error?.code) === 1713 || /Application inspection policy denied this object\.|Production or runtime-only inspection requires allowedToInspect/.test(String(error?.message || error));
  }
  function diagnostic(error) {
    const text = String(error.message || error);
    if (policyDenied(error)) return text + " — Use Jade: Sign In to Database Objects with the application inspection credentials. Access remains controlled by the application.";
    if (
      /\bin use\b|\balready\b.*\bopen\b|\bexclusive\b|(?:\bOpen database\b.*\block(?:ed|ing)?\b)/i.test(
        text,
      )
    )
      return (
        text +
        " — This database may already be open in single-user mode. Close that session yourself, or inspect the isolated working copy."
      );
    return text;
  }
  async function action(fn) {
    try {
      return await fn();
    } catch (error) {
      if (/Database changed|cancelled/i.test(error.message)) return;
      output.appendLine(error.message);
      if (policyDenied(error)) {
        const origin = inspectionActionContext();
        void vscode.window.showErrorMessage(diagnostic(error), 'Sign In…').then(choice => {
          if (choice === 'Sign In…' && matchesInspectionAction(origin)) void signIn(origin);
        });
      } else void vscode.window.showErrorMessage(diagnostic(error));
      return { error: error.message };
    }
  }
  function signIn(origin) {
    if (origin && !matchesInspectionAction(origin)) return Promise.resolve({ cancelled: true });
    if (signInPromise) return signInPromise;
    const version = ++browseVersion, target = session.target;
    const owns = () => !disposed && version === browseVersion && target === session.target;
    const pending = action(async () => {
      await serializeInspectionTransition(async () => {
        if (!owns()) return;
        if (services.isBusy()) throw Error('Wait for the current Jade operation before changing inspection credentials.');
        if (connectionOperation) await cancelConnection();
        if (owns()) await session.disconnect({ disconnect: true });
      });
      if (!owns()) return { cancelled: true };
      // Do not hold the transition lane while a user enters credentials. A target
      // change must be able to cancel this prompt and supersede the reconnect.
      return connect({ forceSignIn: true });
    });
    signInPromise = pending.finally(() => { signInPromise = undefined; });
    return signInPromise;
  }
  function forgetSavedSignIn() {
    if (forgetSignInPromise) return forgetSignInPromise;
    const version = ++browseVersion, target = session.target;
    const owns = () => !disposed && version === browseVersion && target === session.target;
    const pending = action(() => serializeInspectionTransition(async () => {
      if (!owns()) return { cancelled: true };
      if (services.isBusy()) throw Error('Wait for the current Jade operation before forgetting inspection credentials.');
      const scope = inspectionScope || connectionOperation?.config?.workspaceRoots?.[0] || currentConfig?.workspaceRoots?.[0];
      const folder = scope && selectedInspectionFolder(scope);
      const config = folder ? await configured(undefined, folder) : await configuration();
      if (!owns()) return { cancelled: true };
      if (connectionOperation) await cancelConnection();
      if (!owns()) return { cancelled: true };
      selectedInspectionFolder(scope || config.workspaceRoots[0]);
      await deleteInspectionCredentials(context.secrets, inspectionIdentity(config).secretKey);
      if (!owns()) return { forgotten: true, cancelled: true };
      await session.disconnect({ disconnect: true });
      if (owns()) void vscode.window.showInformationMessage?.('Saved inspection sign-in forgotten for this connection. Connect again to sign in.');
      return { forgotten: true };
    }));
    forgetSignInPromise = pending.finally(() => { forgetSignInPromise = undefined; });
    return forgetSignInPromise;
  }
  async function releaseCursor(record) {
    if (record.cursor && session.client && record.generation === session.generation) {
      const cursor = record.cursor;
      record.cursor = undefined;
      try {
        await session.request("release", { cursor });
      } catch {}
    }
  }
  async function copyOid(value) {
    const oid = typeof value === "string" ? value : value?.oid;
    if (validateObjectIdentity(oid))
      throw Error("Select an object with a native identifier first.");
    await vscode.env.clipboard.writeText(oid);
    return oid;
  }
  async function openClassSource(value) {
    const name = value?.className || value?.name,
      schema = value?.schema;
    if (!name || !schema) throw Error("Select an object or class first.");
    const projectRoot = value?.connection?.projectRoot || value?.projectRoot || inspectionScope || currentConfig?.workspaceRoots?.[0];
    const result = services.openClassSource
      ? await services.openClassSource({ schema, className: name, projectRoot })
      : await vscode.commands.executeCommand("jadeNative.findSourceClass", name, schema, projectRoot);
    if (result?.opened === false) {
      const choice = await vscode.window.showInformationMessage?.(
        "No workspace source was found for " +
          schema +
          "::" +
          name +
          ". Pull the schema source to browse its definitions.",
          ...(services.pullSource ? ["Pull source…"] : []),
      );
      if (choice === "Pull source…") await services.pullSource?.({ schema, className: name, projectRoot });
    }
    return result;
  }
  async function inspect(oid, record, visit = true, origin) {
    if (validateObjectIdentity(oid))
      throw Error(validateObjectIdentity(oid));
    if (!session.client) await connect();
    const recipient =
        record ||
        [...panels].find(
          (p) => !p.pinned && p.generation === session.generation,
        ),
      ticket = {};
    if (recipient) recipient.readTicket = ticket;
    else pendingUnpinnedRead = ticket;
    const generation = session.generation;
    const object = await session.request("object", { oid });
    if (validateObjectIdentity(object.oid))
      throw Error("Native inspector returned an invalid object identity.");
    oid = object.oid;
    let source = { available: false, reason: "Local source metadata is unavailable." };
    try { source = await services.sourceContext?.({ schema: object.schema, className: object.className, projectRoot: inspectionScope || currentConfig?.workspaceRoots?.[0] }) || source; }
    catch (error) { source = { available: false, reason: diagnostic(error) }; }
    if (generation !== session.generation || recipient?.disposed) return;
    if (
      recipient
        ? recipient.readTicket !== ticket
        : pendingUnpinnedRead !== ticket
    )
      return;
    if (visit)
      session.visit({
        oid,
        className: object.className,
        schema: object.schema,
      });
    if (!record) {
      record = [...panels].find(
        (p) => !p.pinned && p.generation === generation,
      );
      if (!record) {
        const panel = vscode.window.createWebviewPanel(
          "jade.objectInspector",
          "Jade Object",
          vscode.ViewColumn.Active,
          {
            enableScripts: true,
            enableFindWidget: true,
            localResourceRoots: [
              vscode.Uri.file(path.join(context.extensionPath, "media")),
            ],
          },
        );
        record = { panel, generation, pinned: false, history: new InspectionHistory() };
        record.rendered = new Promise((resolve, reject) => {
          record.renderResolve = resolve;
          record.renderReject = reject;
        });
        record.rendered.catch(() => {});
        record.renderTimer = setTimeout(
          () =>
            record.renderReject(
              Error(
                "Object inspector view did not initialize. Close and reopen the object.",
              ),
            ),
          15000,
        );
        panels.add(record);
        const web = panel.webview,
          nonce = crypto.randomBytes(24).toString("hex"),
          asset = (name) =>
            web
              .asWebviewUri(
                vscode.Uri.file(
                  path.join(context.extensionPath, "media", name),
                ),
              )
              .toString();
        web.html = objectHtml(web.cspSource, nonce, asset);
        const listener = web.onDidReceiveMessage(
          (message) =>
            void action(async () => {
              if (message?.command === "database")
                return vscode.commands.executeCommand(
                  "jadeNative.selectInspectionDatabase",
                );
              if (message?.command === "focusExplorer")
                return vscode.commands.executeCommand(
                  "jadeNative.objects.focus",
                );
              if (record.generation !== session.generation && !["copyOid", "copyValue", "copyKey", "source", "pin", "viewState", "ready", "rendered"].includes(message?.command)) return;
              if (message?.command === "rendered") {
                clearTimeout(record.renderTimer);
                record.renderResolve();
                return;
              }
              if (message?.command === "ready") return sendObject(record);
              if (message?.command === "viewState") {
                if (message.oid === record.object?.oid) record.history.saveView(message);
                return;
              }
              if (message?.command === "copyOid") {
                await copyOid(record.object);
                return record.panel.webview.postMessage({
                  command: "notice",
                  message: "Object ID copied.",
                });
              }
              if (
                message?.command === "copyValue" ||
                message?.command === "copyKey"
              ) {
                const items =
                  message.section === "properties"
                    ? record.object.properties
                    : message.section === "entries"
                      ? record.page?.items
                      : undefined;
                if (
                  !Array.isArray(items) ||
                  !Number.isInteger(message.index) ||
                  message.index < 0 ||
                  message.index >= items.length
                )
                  throw Error(
                    "Select a displayed property or collection entry.",
                  );
                const item = items[message.index],
                  text =
                    message.command === "copyKey"
                      ? String(item.key ?? item.index ?? "")
                      : item.value === "" ? "" : fieldText(item);
                await vscode.env.clipboard.writeText(text);
                return record.panel.webview.postMessage({
                  command: "notice",
                  message:
                    "Displayed " +
                    (message.command === "copyKey" ? "key" : "value") +
                    " copied.",
                });
              }
              if (message?.command === "source")
                return openClassSource({ ...record.object, connection: record.connection });
              if (message?.command === "open")
                return inspect(
                  message.oid,
                  record.pinned ? undefined : record,
                  true,
                  { oid: record.object.oid, schema: record.object.schema, className: record.object.className, property: message.section === "properties" && record.object.properties?.[message.index]?.name, connection: record.connection },
                );
              if (message?.command === "back") return restoreSnapshot(record, record.history.back());
              if (message?.command === "forward") return restoreSnapshot(record, record.history.forward());
              if (message?.command === "refresh")
                return inspect(record.object.oid, record, false);
              if (message?.command === "pin") {
                record.readTicket = {};
                record.pinned = !record.pinned;
                return sendObject(record);
              }
              if (message?.command === "history") return restoreSnapshot(record, record.history.select(message.index));
              if (
                ["next", "first", "pageSize"].includes(message?.command) &&
                record.object.collection
              ) {
                if (record.pendingAction) return;
                if (message.command === "pageSize") {
                  if (![25, 50, 100].includes(message.limit))
                    throw Error("Choose a page size of 25, 50 or 100.");
                  record.limit = message.limit;
                }
                if (message.command === "next" && !record.cursor) return;
                const revision = record.revision,
                  generation = session.generation,
                  oid = record.object.oid,
                  token = {};
                record.pendingAction = token;
                record.error = undefined;
                await sendObject(record);
                try {
                  const cursor =
                    message.command === "next" ? record.cursor : undefined;
                  if (message.command !== "next") await releaseCursor(record);
                  const page = await session.request("collection", {
                    oid,
                    cursor,
                    limit: record.limit || 100,
                  });
                  if (
                    record.revision !== revision ||
                    generation !== session.generation
                  ) {
                    await releaseNativeCursor(page.cursor, generation);
                    return;
                  }
                  record.page = page;
                  record.cursor = page.cursor;
                  record.readAt = new Date().toISOString();
                  Object.assign(record.history.current(), {
                    page,
                    limit: record.limit,
                    readAt: record.readAt,
                    error: undefined,
                  });
                } catch (error) {
                  if (record.revision === revision && generation === session.generation) {
                    record.error = diagnostic(error);
                    Object.assign(record.history.current(), { error: record.error });
                  }
                } finally {
                  if (record.pendingAction === token) {
                    record.pendingAction = undefined;
                    await sendObject(record);
                  }
                }
              }
            }),
        );
        panel.onDidDispose(() => {
          record.disposed = true;
          record.revision = (record.revision || 0) + 1;
          record.readTicket = {};
          clearTimeout(record.renderTimer);
          record.renderReject(Error("Object inspection was cancelled."));
          listener.dispose();
          panels.delete(record);
          void releaseCursor(record);
        });
      }
    }
    const revision = (record.revision || 0) + 1;
    record.revision = revision;
    record.pendingAction = undefined;
    await releaseCursor(record);
    if (record.revision !== revision || generation !== session.generation)
      throw Error("Object inspection was cancelled by newer navigation.");
    record.generation = generation;
    record.connection = Object.freeze({
      name: session.target === "working" ? "Working database" : "Source database",
      path: currentTarget?.databasePath, target: session.target,
      projectRoot: inspectionScope || currentConfig?.workspaceRoots?.[0],
      connection: currentConfig?.connectionName || currentConfig?.name || "Configured connection",
      session: generation, readOnly: true,
    });
    record.source = source;
    record.origin = origin || (record.object?.oid === object.oid ? record.origin : undefined);
    record.object = object;
    record.readAt = new Date().toISOString();
    record.page = undefined;
    record.error = undefined;
    if (object.collection) {
      try {
      const page = await session.request("collection", {
        oid,
        limit: record.limit || 100,
      });
      if (record.revision !== revision || generation !== session.generation) {
        await releaseNativeCursor(page.cursor, generation);
        throw Error("Object inspection was cancelled by newer navigation.");
      }
      record.page = page;
      record.cursor = page.cursor;
      } catch (error) {
        if (generation !== session.generation || record.disposed || record.revision !== revision) return;
        record.error = diagnostic(error);
      }
    }
    record.history.visit({ object, source, page: record.page, connection: record.connection, readAt: record.readAt, limit: record.limit, origin: record.origin, error: record.error });
    record.panel.title = object.className + " · " + oid;
    record.panel.reveal();
    await sendObject(record);
    await record.rendered;
    return { oid, className: object.className, readOnly: true };
  }
  async function restoreSnapshot(record, snapshot) {
    if (!snapshot) return;
    const revision = (record.revision || 0) + 1;
    record.revision = revision;
    record.readTicket = {};
    await releaseCursor(record);
    if (record.disposed || record.revision !== revision) return;
    Object.assign(record, snapshot, { pendingAction: undefined });
    record.panel.title = record.object.className + " · " + record.object.oid;
    // Native cursors were released on navigation. Restart explicitly with First.
    if (record.page) record.page = { ...record.page, hasMore: false, restartRequired: true };
    return sendObject(record);
  }
  async function sendObject(record) {
    if (!record.object || record.disposed) return;
    return record.panel.webview.postMessage({
      command: "object",
      object: record.object,
      source: record.source,
      page: record.page,
      error: record.error,
      stale: record.generation !== session.generation || !session.client,
      pinned: record.pinned,
      readAt: record.readAt,
      busy: Boolean(record.pendingAction),
      limit: record.limit || 100,
      connection: record.connection,
      origin: record.origin,
      view: record.history.current()?.view,
      history: {
        entries: record.history.entries.map(({ object }) => ({ oid: object.oid, schema: object.schema, className: object.className })),
        position: record.history.position,
        back: record.history.position > 0,
        forward: record.history.position < record.history.entries.length - 1,
      },
    });
  }
  async function configurationChanged() {
    ++browseVersion;
    inspectionScope ||= connectionOperation?.config?.workspaceRoots?.[0] || currentConfig?.workspaceRoots?.[0];
    currentConfig = undefined;
    currentTarget = undefined;
    automaticError = undefined;
    await cancelConnection();
    refreshDescription();
    return autoConnectWhenVisible();
  }
  for (const subscription of [
    vscode.workspace.onDidChangeConfiguration?.(event => {
      if (event.affectsConfiguration("jadeNative")) return configurationChanged().catch(error => output.appendLine(error.message));
    }),
    vscode.workspace.onDidSaveTextDocument?.(document => {
      const config = connectionOperation?.config || currentConfig;
      if (document.uri.scheme === "file" &&
          (config?.configFile && path.resolve(config.configFile) === path.resolve(document.uri.fsPath) ||
           path.basename(document.uri.fsPath).toLowerCase() === "jade.json" &&
           config?.workspaceRoots?.some(root => path.resolve(root, "jade.json") === path.resolve(document.uri.fsPath))))
        return configurationChanged().catch(error => output.appendLine(error.message));
    }),
  ]) if (subscription) context.subscriptions.push(subscription);
  context.subscriptions.push(
    events,
    catalogueEvents,
    output,
    view,
    watchInspectionView(view),
    status,
    {
      dispose() {
        disposed = true;
        connectionOperation?.cancellation.cancel();
        connectionOperation?.controller.abort();
        for (const record of panels) record.panel.dispose();
        // The shared CLI service may already be disposed during extension shutdown.
        void session.disconnect().catch(() => {});
      },
    },
    vscode.commands.registerCommand("jadeNative.selectInspectionDatabase", () =>
      action(async () => {
        const version = ++browseVersion;
        const ownsTransition = () => version === browseVersion && !disposed;
        let config;
        try {
          config = await configuration();
        } catch (error) { if (/cancelled/i.test(error.message)) return { cancelled: true }; }
        if (!ownsTransition()) return { cancelled: true };
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: "Working database",
              description: "Isolated local build/test copy",
              detail: config
                ? (await services.workingLocation(config)).databasePath
                : "",
              target: "working",
            },
            {
              label: "Source database",
              description: "Configured pull/publish database",
              detail: config?.databasePath,
              target: "source",
            },
          ],
          {
            title: "Choose database to inspect — read-only",
            placeHolder: "Switching disconnects and clears inspection history",
          },
        );
        if (!choice || !["source", "working"].includes(choice.target)) return;
        return serializeInspectionTransition(async () => {
          if (!ownsTransition()) return { cancelled: true };
          if (connectionOperation) await cancelConnection();
          if (!ownsTransition()) return { cancelled: true };
          await session.select(choice.target);
          if (!ownsTransition()) return { cancelled: true };
          currentTarget = undefined;
          refreshDescription();
          events.fire();
          return { selection: choice.target, readOnly: true };
        });

      }),
    ),
    vscode.commands.registerCommand("jadeNative.signInObjects", signIn),
    vscode.commands.registerCommand("jadeNative.forgetInspectionSignIn", forgetSavedSignIn),
    vscode.commands.registerCommand("jadeNative.connectObjects", () =>
      {
        if (forgetSignInPromise) return forgetSignInPromise;
        if (signInPromise) return signInPromise;
        if (connectionOperation?.actionPromise) return connectionOperation.actionPromise;
        const pending = action(connect);
        if (connectionOperation) connectionOperation.actionPromise = pending;
        return pending;
      },
    ),
    vscode.commands.registerCommand("jadeNative.disconnectObjects", () =>
      action(async () => {
        if (services.isBusy()) throw Error('Wait for the current Jade operation or cancel it first.');
        automaticDisabled = true;
        ++browseVersion;
        if (connectionOperation) await cancelConnection();
        const target = session.target, generation = session.generation;
        const config = currentConfig || await configuration();
        if (target !== session.target || generation !== session.generation) throw Error('Database selection changed while disconnecting.');
        if (services.isBusy()) throw Error('Wait for the current Jade operation or cancel it first.');
        const client = session.client;
        await session.disconnect({ disconnect: true });
        if (!client) {
          if (services.disconnectTarget) await services.disconnectTarget(config, target);
          else await CliInspectionTransport.disconnectTarget(services.client, { config, target });
        }
      }),
    ),
    vscode.commands.registerCommand("jadeNative.cancelObjectInspection", () =>
      action(() => { automaticDisabled = true; ++browseVersion; return cancelConnection(); }),
    ),
    vscode.commands.registerCommand("jadeNative.refreshObjects", () =>
      action(async () => {
        await resetPages();
        await connect();
        events.fire();
      }),
    ),
    vscode.commands.registerCommand("jadeNative.findObjectClass", value => action(() => findClass(value))),
    vscode.commands.registerCommand("jadeNative.browseDatabaseClasses", value => action(() =>
      classCatalogue.show({ schema: value?.kind === "schema" ? value.name : typeof value === "string" ? value : undefined }))),
    vscode.commands.registerCommand("jadeNative.pageObjectSchemas",offset=>action(async()=>{
      if(!Number.isSafeInteger(offset)||offset<0)throw Error("Invalid schema page offset");
      await loadCatalog(true,{offset});events.fire();
    })),
    vscode.commands.registerCommand("jadeNative.pageObjectClasses",(schemaName,offset)=>action(async()=>{
      const schema=schemaNodes.get(schemaName);
      if(!schema||!classBrowser)return;
      if(!Number.isSafeInteger(offset)||offset<0)throw Error("Invalid class page offset");
      const previous=catalogClassPages.get(JSON.stringify([schemaName,classOffsets.get(schemaName)||0]));
      if(previous&&previous.offset!==offset)await Promise.all(previous.items.map(row=>discardClassPage(row.oid)));
      classOffsets.set(schemaName,offset);
      await classChildren(schema);events.fire(schema);
      return {schema:schemaName,offset,total:classBrowser.schemas.get(schemaName)?.total};
    })),
    vscode.commands.registerCommand("jadeNative.filterObjectInstances", row => action(() => filterInstances(row))),
    vscode.commands.registerCommand("jadeNative.moreObjectInstances", (row) =>
      action(async () => {
        await classPage(row, true);
        events.fire();
      }),
    ),
    vscode.commands.registerCommand("jadeNative.firstObjectInstances", (row) =>
      action(async () => {
        await discardClassPage(row.oid);
        events.fire();
      }),
    ),
    vscode.commands.registerCommand("jadeNative.copyObjectOid", (value) =>
      action(() => copyOid(value)),
    ),
    vscode.commands.registerCommand(
      "jadeNative.openObjectClassSource",
      (value) => action(() => openClassSource(value)),
    ),
    vscode.commands.registerCommand("jadeNative.inspectObject", (oid) =>
      action(async () => {
        if (typeof oid !== "string")
          oid = await vscode.window.showInputBox({
            title: "Inspect native Jade object",
            prompt: "Jade object ID from this database",
            validateInput: validateObjectIdentity,
          });
        if (oid) return inspect(oid);
      }),
    ),
    vscode.commands.registerCommand("jadeNative.toggleSystemObjects", () =>
      action(async () => {
        showSystem = !showSystem;
        await resetPages();
        if (session.client) await loadCatalog();
        events.fire();
      }),
    ),
    vscode.commands.registerCommand("jadeNative.toggleObjectSubclasses", () =>
      action(async () => {
        subclasses = !subclasses;
        await resetPages();
        view.title =
          "Database Objects" + (subclasses ? " · Include subclasses" : "");
        events.fire();
      }),
    ),
  );
  return {
    session,
    provider,
    view,
    classCatalogue,
    instanceCatalogue: row => instanceCatalogues.get(instanceCatalogueKey(row))?.controller,
    browseInstances,
    connectWorkingProject,
    watchInspectionView,
    hasWorkingConfiguration,
    workingCatalogue,
    workingSchemaChoices,
    onDidChangeCatalogue: catalogueEvents.event,
    ownsLock: () => lock,
    releaseForOperation: async () => {
      ++browseVersion;
      if (session.client && session.target === 'working' && currentConfig)
        automaticAttempts.delete(inspectionIdentity(currentConfig).secretKey);
      await cancelConnection();
      if (lock) {
        lockOwner = undefined;
        await setLock(false);
      }
      return !disposed;
    },
  };
}
function objectHtml(csp, nonce, asset) {
  return `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${asset("elements-lite.css")}"><link rel="stylesheet" href="${asset("objects.css")}"></head><body>
<header class="page-header"><div><div class="eyebrow">JADE / OBJECT EXPLORER</div><h1 id="title">Loading object…</h1><p id="schema"></p><p id="project" class="help"></p><p id="source-context" class="help"></p></div><span class="badge readonly-badge">Read-only</span></header>
<section class="connection-bar" aria-label="Database connection"><button class="environment" id="database" title="Select Working or Source database"><span id="environment">Working database</span><span aria-hidden="true">⌄</span></button><span class="connection-status" id="connection-status"><span class="status-dot"></span><span id="status-label">Connecting</span></span><p id="connection" class="connection-path"></p><button class="quiet-button" id="focusExplorer" title="Show schemas, classes and instances in the sidebar">Database Objects ↗</button></section>
<nav class="object-toolbar" aria-label="Object navigation"><div class="toolbar-group"><button class="vscode-button secondary" id="back" title="Previous inspected object (Alt+Left)">← Back</button><button class="vscode-button secondary" id="forward" title="Next inspected object (Alt+Right)">Forward →</button></div><div class="toolbar-group"><button class="vscode-button secondary" id="refresh" title="Retrieve the object's current database values">Refresh</button><details class="inspection-more" id="inspection-more" open><summary>More</summary><div class="more-actions"><label class="history-label"><span class="sr-only">Inspection history</span><select id="history" aria-label="Inspection history"><option>History</option></select></label><button class="vscode-button secondary" id="pin" aria-pressed="false" title="Keep this tab when opening other objects">Pin tab</button></div></details><button class="vscode-button secondary" id="source" title="Open this class in the workspace source browser">Open class source</button></div></nav>
<div class="identity-bar"><p class="identity" id="identity"></p><button class="quiet-button" id="copyOid" title="Copy the complete object identifier (Ctrl+Shift+C)">Copy ID</button></div><p id="state" class="state" role="status"></p><p id="pin-help" class="help"></p><p id="origin" class="help"></p>
<section class="card" id="object-properties"><div class="section-heading"><h2>Properties <span class="count" id="property-count"></span></h2><label class="filter-label"><span class="sr-only">Filter properties</span><input class="vscode-textfield" type="search" id="properties-filter" placeholder="Find a property or value…" aria-label="Filter property names, types and values"></label></div><div class="table-wrap"><table><caption class="sr-only">Object properties and values</caption><thead><tr><th scope="col">Property</th><th scope="col">Type</th><th scope="col">Value</th></tr></thead><tbody id="properties"></tbody></table></div></section>
<section class="card" id="collection" hidden><div class="collection-heading"><div><h2>Collection entries <span class="count" id="entry-count"></span></h2><p class="help">Native keys and indexes. Open a reference to inspect its object.</p></div><div class="pager"><label class="page-size-label">Page size<select id="page-size" aria-label="Entries per page"><option value="25">25</option><option value="50">50</option><option value="100" selected>100</option></select></label><button class="vscode-button secondary" id="first" title="Restart collection traversal at its first entry">First</button><button class="vscode-button secondary" id="next" title="Retrieve the next page in native collection order">Next →</button></div></div>
<div class="filters"><label class="filter-label"><span class="sr-only">Filter entries on this page</span><input class="vscode-textfield" type="search" id="entries-filter" placeholder="Filter this page…" aria-label="Filter entries on the current page"></label><label class="sort-label">Display order<select id="entries-sort"><option value="native">Native order</option><option value="key-asc">Key / index ↑</option><option value="key-desc">Key / index ↓</option><option value="value-asc">Value A → Z</option><option value="value-desc">Value Z → A</option><option value="type-asc">Type A → Z</option></select></label><details class="column-picker"><summary>Columns</summary><div><label><input id="show-key" type="checkbox" checked> Key / index</label><label><input id="show-type" type="checkbox" checked> Type</label></div></details></div><p class="help" id="display-note">Filtering and display order apply to this page only. Native collection order is unchanged.</p>
<div class="table-wrap"><table><caption class="sr-only">Collection entries on the current page</caption><thead><tr><th scope="col" class="key-column">Key / index</th><th scope="col" class="type-column">Type</th><th scope="col">Value</th></tr></thead><tbody id="entries"></tbody></table></div><footer class="page-footer"><p id="page-status" role="status"></p><button class="quiet-button" id="clear-filter" hidden>Clear page filter</button></footer></section>
<p class="keyboard-help">Tab between controls · Enter opens references · Alt+Left / Right navigates history · Ctrl+Shift+C copies the object ID</p>
<script nonce="${nonce}" src="${asset("object-page.js")}"></script><script nonce="${nonce}" src="${asset("objects.js")}"></script></body></html>`;
}
module.exports = { registerObjectExplorer, objectHtml };
