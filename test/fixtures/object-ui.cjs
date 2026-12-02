"use strict";
const { EventEmitter } = require("node:events"),
  fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { registerObjectExplorer } = require("../../extension/src/object-explorer");
const oid = (n) => n === 10 ? "51.1 (t)" : n === 20 ? "66.101.305.2.1" : `9002.${n}`;
function setup({ catalogHandler, delayedBusy = false, authentication = false, nativeTarget = false, sourceContext, openClassSource, configError, pullSource, closeSubsequentAutomatically = false, projectScopedConfig = false, resolveInspectionTarget, secretStorage, resolveConfig, closeAutomatically = false, initiallyVisible = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jade-object-ui-")),
    commands = new Map(),
    configCalls = [],
    statuses = [],
    panels = [],
    clients = [],
    changes = [],
    configFiles = [],
    errors = [],
    copied = [],
    sessionData = [],
    targetDisconnections = [],
    progressOperations = [],
    contexts = new Map(),
    prompts = [], outputLines = [], transportOptions = [];
  let busy = false,
    allowBusy, configurationListener, saveListener, visibilityListener;
  const uri = (file) => ({
      scheme: "file",
      fsPath: file,
      toString: () => file,
    }),
    folder = { name: "source", uri: uri(path.join(root, "source")) };
  fs.mkdirSync(folder.uri.fsPath);
  class Emitter {
    constructor() {
      this.e = new EventEmitter();
      this.event = (fn) => {
        this.e.on("value", fn);
        return { dispose: () => this.e.off("value", fn) };
      };
    }
    fire(v) {
      this.e.emit("value", v);
    }
    dispose() {
      this.e.removeAllListeners();
    }
  }
  const disposable = { dispose() {} },
    view = { dispose() {}, reveal: async () => {}, visible: initiallyVisible,
      onDidChangeVisibility: listener => { visibilityListener = listener; return disposable; } },
    vscode = {
      CancellationTokenSource: class {
        constructor() { this.events = new Emitter(); this.token = { isCancellationRequested: false, onCancellationRequested: this.events.event }; }
        cancel() { this.token.isCancellationRequested = true; this.events.fire(); }
        dispose() { this.events.dispose(); }
      },
      ProgressLocation: { Notification: 15 },
      EventEmitter: Emitter,
      ThemeIcon: class {
        constructor(name) {
          this.name = name;
        }
      },
      TreeItem: class {
        constructor(label, state) {
          this.label = label;
          this.collapsibleState = state;
        }
      },
      TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
      StatusBarAlignment: { Left: 1 },
      ViewColumn: { Active: 1 },
      Uri: { file: uri },
      env: { clipboard: { writeText: async (text) => copied.push(text) } },
      window: {
        withProgress: async (options, run) => {
          const reports = [], listeners = new Set();
          const operation = { options, reports, cancel: () => { for (const listener of listeners) listener(); } };
          progressOperations.push(operation);
          return run({ report: value => reports.push(value) }, { onCancellationRequested: listener => { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; } });
        },
        activeTextEditor: {
          document: { uri: uri(path.join(folder.uri.fsPath, "Fish.cls")) },
        },
        createOutputChannel: () => ({
          append() {},
          appendLine(text) { outputLines.push(text); },
          dispose() {},
        }),
        createStatusBarItem: () => { const status={show(){},dispose(){}};statuses.push(status);return status; },
        createTreeView: (_id, options) => { view.provider = options.treeDataProvider; return view; },
        showQuickPick: async () => ({ target: "source" }),
        showInputBox: async (options) => {
          prompts.push(options);
          return options.password ? "private-password" : "developer";
        },
        showErrorMessage: async (message) => {
          errors.push(message);
        },
        createWebviewPanel: () => {
          let receive, dispose;
          const panel = {
            webview: {
              cspSource: "vscode-resource:",
              asWebviewUri: (u) => u.fsPath,
              postMessage: async (m) => {
                panel.messages.push(m);
                if (m.command === "object")
                  queueMicrotask(() => receive?.({ command: "rendered" }));
                return true;
              },
              onDidReceiveMessage: (fn) => {
                receive = fn;
                return disposable;
              },
            },
            messages: [],
            onDidDispose: (fn) => { dispose=fn; return disposable; },
            reveal() {},
            dispose() {
              dispose?.();
            },
            receive: async (m) => {
              receive(m);
              await new Promise((r) => setImmediate(r));
            },
          };
          panels.push(panel);
          return panel;
        },
      },
      workspace: {
        onDidChangeConfiguration: fn => { configurationListener=fn; return disposable; },
        onDidSaveTextDocument: fn => { saveListener=fn; return disposable; },
        workspaceFolders: [folder],
        getWorkspaceFolder: () => folder,
      },
      commands: {
        registerCommand: (name, fn) => {
          commands.set(name, fn);
          return disposable;
        },
        executeCommand: async (name, ...args) => { if (name === 'setContext') contexts.set(args[0], args[1]); return commands.get(name)?.(...args); },
      },
    };
  const config = {
    installPath: "C:/Jade",
    databasePath: path.join(root, "database"),
    iniPath: path.join(root, "jade.ini"),
    server: "multiUser",
    schema: "Pets",
    storagePath: path.join(root, "storage"),
    workspaceRoots: [folder.uri.fsPath],
  };
  const secretValues = new Map(), secretCalls = [];
  const secrets = secretStorage === undefined ? {
    get: async key => { secretCalls.push({ operation: "get", key }); return secretValues.get(key); },
    store: async (key, value) => { secretCalls.push({ operation: "store", key }); secretValues.set(key, value); },
    delete: async key => { secretCalls.push({ operation: "delete", key }); secretValues.delete(key); },
  } : secretStorage;
  const context = {
    secrets,
    subscriptions: [],
    globalStorageUri: uri(path.join(root, "global")),
    extensionPath: root,
  };
  const controller = registerObjectExplorer(vscode, context, {
    sourceContext,
    openClassSource,
    pullSource,
    config: (doc, folder) => { configCalls.push({ doc, folder }); if (configError) throw configError instanceof Error ? configError : Error(configError); if (resolveConfig) return resolveConfig(doc, folder, config); return projectScopedConfig && folder ? {...config,workspaceRoots:[folder.uri.fsPath],databasePath:path.join(folder.uri.fsPath,"system")} : config; },
    inspectionTarget: async (config,selection,output) => { if(resolveInspectionTarget) return resolveInspectionTarget(config,selection,output); if(delayedBusy) await new Promise(r => allowBusy=r); return ({...config,readOnly:true,...(nativeTarget?{databasePath:path.join(root,'actual-native-working/system'),iniPath:path.join(root,'actual-native-working/working.ini'),server:'singleUser'}:{})}); },
    workingLocation: async () => ({databasePath:path.join(root,'actual-native-working/system')}),
    disconnectTarget: async (config,target) => { targetDisconnections.push({config,target}); },
    isBusy: () => busy,
    setBusy: async (value) => {
      busy = value;
      changes.push(value);
      if (value && delayedBusy) await new Promise((r) => (allowBusy = r));
    },
    createTransport: options => {
      transportOptions.push(options);
      sessionData.push({ ...options.config, target: options.target });
      const c = new EventEmitter();
      const denied = typeof authentication === "function" ? authentication(options.config, clients.length) : authentication && !options.config.user;
      c.ready = denied
        ? Promise.reject(Object.assign(Error("Access denied"), { code: 1713 }))
        : Promise.resolve();
      c.closed = new Promise((r) => (c.closeResolve = r));
      c.stop = options => {
        c.stopOptions = options;
        c.stopCalled = true;
        if (denied || closeAutomatically || closeSubsequentAutomatically && clients.indexOf(c) > 0) queueMicrotask(() => c.finishClose());
        return c.closed;
      };
      c.finishClose = () => {
        c.emit("close", 0);
        c.closeResolve(0);
      };
      c.requests = [];
      c.request = async (command, args) => {
        c.requests.push({ command, args });
        if (command === "catalog" && catalogHandler) return catalogHandler(args, c);
        if (command === "catalog" && args?.view) {
          const schemas=[{name:"Pets",oid:oid(1),total:1,schemaOffset:0},...(args.includeSystem?[{name:"RootSchema",oid:oid(900),total:0,schemaOffset:1}]:[])];
          const classes=[{name:"Fish",schema:"Pets",oid:oid(2),schemaOffset:0}];
          const values=(args.view==="schemas"?schemas:classes).filter(row=>(!args.schema||(args.view==="schemas"?row.name:row.schema)===args.schema)&&(!args.name||row.name===args.name)&&(!args.query||(row.schema+"::"+row.name).toLowerCase().includes(args.query.toLowerCase())));
          const offset=args.offset||0,rows=values.slice(offset,offset+args.limit);
          return {readOnly:true,catalogueVersion:1,snapshotId:"fixture-snapshot",view:args.view,rows,total:values.length,offset,next_offset:offset+rows.length<values.length?offset+rows.length:null,totalClasses:1};
        }
        if (command === "catalog")
          return {
            schemas: [
              {
                name: "Pets",
                oid: oid(1),
                classes: [{ name: "Fish", schema: "Pets", oid: oid(2) }],
              },
              ...(args?.includeSystem
                ? [{ name: "RootSchema", oid: oid(900), classes: [] }]
                : []),
            ],
          };
        if (command === "instances") {
          const offset = args.cursor ? 100 : 0;
          return {
            items: Array.from({ length: 100 }, (_, i) => ({
              oid: oid(10 + i + offset),
              className: "Fish",
              schema: "Pets",
              label: "Fish " + (i + offset),
            })),
            cursor: args.cursor ? null : "next-100",
            hasMore: !args.cursor,
          };
        }
        if (command === "object")
          return {
            oid: args.oid,
            className: "Fish",
            schema: "Pets",
            collection: false,
            properties: [{ name: "name", type: "String", value: "Bubbles" }],
            readOnly: true,
          };
        return { readOnly: true };
      };
      clients.push(c);
      return c;
    },
  });
  return {
    vscode,
    controller,
    commands,
    configCalls,
    config,
    secrets,
    secretValues,
    secretCalls,
    statuses,
    panels,
    clients,
    changes,
    configFiles,
    errors,
    copied,
    sessionData,
    transportOptions,
    targetDisconnections,
    prompts,
    outputLines,
    progressOperations,
    view,
    contexts,
    root,
    allowBusy: () => allowBusy?.(),
    setViewVisible: visible => { view.visible = visible; return visibilityListener?.({ visible }); },
    changeConfiguration: event => configurationListener?.(event),
    saveConfiguration: file => saveListener?.({uri:uri(file)}),
    busy: () => busy,
    setExternalBusy: (value) => (busy = value),
    async connect() {
      await commands.get("jadeNative.selectInspectionDatabase")();
      await commands.get("jadeNative.connectObjects")();
    },
    disposeExtension() { for (const item of context.subscriptions) item.dispose?.(); },
    async cleanup() {
      for (const client of clients)
        if (
          client.stopCalled !== undefined ||
          controller.session.client === client
        )
          client.finishClose();
      await controller.releaseForOperation();
      for (const item of context.subscriptions) item.dispose?.();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}


module.exports={setup,oid};
