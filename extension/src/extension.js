'use strict';
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { resolveConfig, inspectInstall, schemaFromSource, explicitlyConfigured } = require('./config');
const {resolveWorkingDirectory}=require('./working-directory');
const {isManagedProjectPath}=require('./source-index-scope');
const { startCpp } = require('./cpp-runner');
const { CliWorkingSession } = require('./cli-client');
const { resolvePublishConfig, startPublish } = require('./publish');
const { testLenses } = require('./local-tests');
const {resolveJadeSource,jadeSourceUri}=require('./active-jade-source');
const {diagnosticLocation,diagnosticLines}=require('./compiler-diagnostic-presentation');

let activeNativeService;

const keys = ['installPath', 'workingSeedDirectory', 'databasePath', 'iniPath', 'characterSet', 'schema', 'server', 'application', 'cacheDirectory', 'testTimeoutSeconds', 'sourcePreparationTimeoutSeconds', 'workingDatabaseTimeoutSeconds', 'extractionDirectory', 'extractionTimeoutSeconds', 'cppHelperPath', 'systemSnapshotPath', 'workingDatabaseDirectory', 'testDependencyScope', 'disableJadeGitForWorking'];
function defaults(resource) {
  const settings = vscode.workspace.getConfiguration('jadeNative', resource);
  const values = Object.fromEntries(keys.map(key => [key, settings.get(key)]));
  const characterSet = settings.inspect?.('characterSet');
  if (!['globalValue', 'workspaceValue', 'workspaceFolderValue', 'globalLanguageValue', 'workspaceLanguageValue', 'workspaceFolderLanguageValue'].some(scope => characterSet?.[scope] !== undefined))
    delete values.characterSet;
  values.workingJadeGitPolicy = values.disableJadeGitForWorking === true ? 'disabled' : 'inherit';
  delete values.disableJadeGitForWorking;
  return values;
}
function explicitDefaults(resource) {
  const settings = vscode.workspace.getConfiguration('jadeNative', resource);
  const values = explicitlyConfigured(settings, keys);
  if (Object.hasOwn(values, 'disableJadeGitForWorking')) {
    values.workingJadeGitPolicy = values.disableJadeGitForWorking === true ? 'disabled' : 'inherit';
    delete values.disableJadeGitForWorking;
  }
  return values;
}

function expand(value, folder, resource=jadeSourceUri(vscode)) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{env:([^}]+)\}/g, (_, name) => process.env[name] || '')
    .replaceAll('${workspaceFolder}', folder?.uri.fsPath || '')
    .replaceAll('${userHome}', os.homedir())
    .replaceAll('${file}', resource?.fsPath || '');
}

async function detectSettings(selectedResource, cancellationToken, options={}) {
  const cancelled = () => cancellationToken?.isCancellationRequested;
  if (cancelled()) return;
  const prompt = async show => {
    if (cancelled()) return;
    if (!cancellationToken) return show();
    let subscription;
    try {
      const cancellation = new Promise(resolve => {
        subscription = cancellationToken.onCancellationRequested(() => resolve(undefined));
      });
      if (cancelled()) return;
      const value = await Promise.race([show(), cancellation]);
      return cancelled() ? undefined : value;
    } finally { subscription?.dispose(); }
  };
  const chooseFolder = title => prompt(() => vscode.window.showOpenDialog({ title, canSelectFolders: true, canSelectFiles: false, canSelectMany: false }));
  if (process.platform !== 'win32') throw new Error('This native proof currently supports Windows x64.');
  const resource = selectedResource || jadeSourceUri(vscode) || vscode.workspace.workspaceFolders?.[0]?.uri;
  const folder = resource ? vscode.workspace.getWorkspaceFolder(resource) : undefined;
  if (!folder) throw new Error('Open a workspace folder before detecting Jade settings.');
  const sameFolder = () => {
    const current = vscode.workspace.getWorkspaceFolder(folder.uri);
    return current && path.resolve(current.uri.fsPath).toLowerCase() === path.resolve(folder.uri.fsPath).toLowerCase();
  };
  const settings = vscode.workspace.getConfiguration('jadeNative', folder.uri);
  const privateRuntimeSnapshot=options.privateRuntime?.values();
  const existingCheckout=options.existingWorking&&options.deferSave;
  const resolved=options.resolved||{};
  const selectionKeys=options.checkout&&options.deferSave?['installPath','workingSeedDirectory']:
    existingCheckout?['installPath','databasePath','iniPath','server']:undefined;
  const currentSettings=()=>vscode.workspace.getConfiguration('jadeNative',folder.uri);
  const folderValue=(current,key)=>current.inspect?current.inspect(key)?.workspaceFolderValue:current.get(key);
  const selectionSnapshot=selectionKeys?Object.fromEntries(selectionKeys.map(key=>[key,{raw:folderValue(settings,key),effective:settings.get(key)}])):undefined;
  const unchanged=(key,previous)=>{
    const current=currentSettings(), snapshot=selectionSnapshot?.[key];
    return (!current.inspect||Object.is(folderValue(current,key),snapshot?snapshot.raw:previous))&&
      (!snapshot||Object.is(current.get(key),snapshot.effective));
  };
  let installPath=options.checkout?resolved.installPath:undefined, savedInstallPath, forwardedInstallPath;
  if(existingCheckout){
    const effective=resolved.installPath||expand(settings.get('installPath'),folder,folder.uri);
    if(typeof effective==='string'&&effective&&fs.existsSync(path.join(effective,'bin','jom.dll'))){
      installPath=effective;
      if(!resolved.installPath)forwardedInstallPath=effective;
    }
  }
  const pickInstallation=!installPath;
  if(!installPath){
  const candidates = new Set([settings.get('installPath'), process.env.JADE_INSTALL].filter(Boolean));
  const drive = process.env.SystemDrive || 'C:';
  for (const entry of fs.readdirSync(drive + path.sep, { withFileTypes: true })) {
    if (entry.isDirectory() && /^jade\d{4}$/i.test(entry.name)) candidates.add(path.join(drive + path.sep, entry.name));
  }
  const valid = [...candidates].filter(candidate => fs.existsSync(path.join(candidate, 'bin', 'jom.dll')));

  if (valid.length) {
    const selected = await prompt(() => vscode.window.showQuickPick([
      ...valid.map(directory => ({ label: directory, description: 'Detected Jade installation', directory })),
      { label: 'Browse to another installation folder…', browse: true },
    ], { title: 'Choose Jade installation folder', placeHolder: 'Select or browse to the installation folder containing bin/jom.dll, separate from your source folder.' }, cancellationToken));
    if (!selected) return;
    if (!selected.browse) installPath = selected.directory;
    else installPath = (await chooseFolder('Select Jade installation folder (contains bin/jom.dll)'))?.[0]?.fsPath;
  } else installPath = (await chooseFolder('Select Jade installation folder (contains bin/jom.dll)'))?.[0]?.fsPath;
  }
  if (!installPath || cancelled()) return;
  const detected = inspectInstall(installPath);
  if(existingCheckout&&pickInstallation){
    if(!sameFolder())return;
    if(!unchanged('installPath'))throw Error('Runtime settings changed during selection; restart setup.');
    // The installation is a local preference. Selecting it does not accept a database.
    await currentSettings().update('installPath',detected.installPath,vscode.ConfigurationTarget.WorkspaceFolder);
    savedInstallPath=forwardedInstallPath=detected.installPath;
    if(cancelled())return;
  }
  let values;
  if(options.checkout){
    const seed=options.resolved?.workingSeedDirectory||settings.get('workingSeedDirectory')||(await chooseFolder('Select the approved vendor-only Fresh Copy seed directory'))?.[0]?.fsPath;
    if(!seed||cancelled()||!sameFolder())return;
    values={};
    if(!options.resolved?.installPath)values.installPath=detected.installPath;
    if(!options.resolved?.workingSeedDirectory)values.workingSeedDirectory=seed;
  }else{
  if(existingCheckout){
    if(resolved.databasePath&&resolved.databasePath!==detected.databasePath){
      detected.databasePath=resolved.databasePath;
      detected.iniPath=path.join(resolved.databasePath,'jade.ini');
      detected.serverFromIni=detected.serverConnection='';
    }
    if(resolved.iniPath)detected.iniPath=resolved.iniPath;
  }
  if (!detected.databasePath) {
    detected.databasePath = (await chooseFolder('Select Jade database directory'))?.[0]?.fsPath;
    if (!detected.databasePath || cancelled()) return;
    if (!fs.existsSync(path.join(detected.databasePath, '_control.dat'))) throw new Error('Selected database has no _control.dat.');
    detected.iniPath = path.join(detected.databasePath, 'jade.ini');
  }
  if (!fs.existsSync(detected.iniPath)) {
    detected.iniPath = (await prompt(() => vscode.window.showOpenDialog({ title: 'Select Jade INI file', canSelectFiles: true, canSelectMany: false, filters: { 'Jade INI': ['ini'] } })))?.[0]?.fsPath;
    if (!detected.iniPath || cancelled()) return;
  }
  const selection = existingCheckout&&['singleUser','multiUser'].includes(resolved.server)?{value:resolved.server}:await prompt(() => vscode.window.showQuickPick([
    { label: 'Single user', description: 'Open the local database directly', value: 'singleUser' },
    { label: 'Multi user', description: detected.serverConnection || 'Connect using the selected INI', value: 'multiUser' }
  ], { title: `Jade server mode (INI: ${detected.serverFromIni || 'unspecified'})` }, cancellationToken));
  if (!selection || cancelled() || !sameFolder()) return;
  values = { installPath: detected.installPath, databasePath: detected.databasePath, iniPath: detected.iniPath, server: selection.value };
  if(existingCheckout){
    delete values.installPath;
    for(const key of Object.keys(values))if(values[key]===resolved[key])delete values[key];
  }
  }
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,selectionSnapshot?.[key]?selectionSnapshot[key].raw:folderValue(settings,key)]));
  const written=new Map();
  const changed=()=>Object.keys(values).some(key=>!unchanged(key,previous[key]));
  const persist=async()=>{
  if(options.deferSave&&changed())throw Error('Runtime settings changed after review; restart setup.');
  // Settings updates are uncancellable: finish the started save before Connect settles.
  let saved = 0;
  try {
    for (const [key, value] of Object.entries(values)) {
      if (!sameFolder()) throw new Error('Selected workspace folder changed; restart runtime setup.');
      if(options.deferSave&&!unchanged(key,previous[key]))throw Error('Runtime settings changed after review; restart setup.');
      await currentSettings().update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
      written.set(key,value);saved++;
    }
  } catch (error) {
    throw new Error(`Jade runtime settings save failed after ${saved} of ${Object.keys(values).length} fields; earlier saves remain. ${error.message}`, { cause: error });
  }
  if (cancelled()) return;
  if(!options.deferSave)void vscode.window.showInformationMessage(options.checkout?'Jade installation and vendor seed saved. Continuing project setup.':'Jade runtime settings saved. You can now connect to Database Objects.');
  return values;
  };
  if(options.deferSave){
    if(changed())throw Error('Runtime settings changed during selection; restart setup.');
    if(options.privateRuntime){
      const transaction=options.privateRuntime.stage(values,{previous:privateRuntimeSnapshot,validate:()=>{if(!sameFolder())throw Error('Selected workspace folder changed; restart runtime setup.');if(changed())throw Error('Runtime settings changed after review; restart setup.');}});
      return {settings:Object.fromEntries(Object.entries(values).map(([key,value])=>[key,expand(value,folder,folder.uri)])),...transaction};
    }
    let attempted=false;
    const overrides=forwardedInstallPath?{...values,installPath:forwardedInstallPath}:values;
    return {settings:Object.fromEntries(Object.entries(overrides).map(([key,value])=>[key,expand(value,folder,folder.uri)])),...(savedInstallPath?{savedInstallPath}:{}),commit:async()=>{attempted=true;return persist();},rollback:async()=>{
      if(!attempted)return;
      const failures=[];
      for(const [key,value] of written){
        if(settings.inspect&&!Object.is(folderValue(currentSettings(),key),value)){failures.push(key+' changed during setup; user value preserved.');continue;}
        try{await currentSettings().update(key,previous[key],vscode.ConfigurationTarget.WorkspaceFolder);written.delete(key);}catch(error){failures.push(error.message);}
      }
      if(failures.length)throw Error('Runtime settings rollback failed: '+failures.join('; '));
      attempted=false;
    }};
  }
  return persist();
}

async function detectSettingsCommand(resource, cancellationToken) {
  try { return await detectSettings(resource, cancellationToken); }
  catch (error) { void vscode.window.showErrorMessage(error.message); }
}
function activate(context) {
  const nativeTests = new CliWorkingSession({entry:path.join(context.extensionPath,'vendor','jade-tools-cli','jade-cli.exe')});
  activeNativeService = nativeTests;
  require('./cli-gateway').configure(nativeTests);
  context.subscriptions.push(nativeTests,{dispose:()=>require('./cli-gateway').configure(undefined)});
  let configFor = folder => ({sourceFormat:'jox',...Object.fromEntries(Object.entries(explicitDefaults(folder.uri)).map(([key,value])=>[key,expand(value,folder,folder.uri)]))});
  const inspectionConfigFor = folder => require('./inspection-config').inspectionConfiguration(nativeTests,folder.uri.fsPath,configFor(folder));
  let objectExplorer;
  const source = require('./register-jox-workspace').registerJoxWorkspace(vscode,context,{
    client:nativeTests,configFor,instances:row=>objectExplorer?.browseInstances(row),
    workingSchemaChoices:folder=>objectExplorer?.workingSchemaChoices(folder)
  });
  objectExplorer = require('./object-explorer').registerObjectExplorer(vscode,context,{
    client:nativeTests,isBusy:()=>source.workspace.executing,
    config:(_document,folder)=>{
      const selected=folder||source.workspace.projectForUri(_document?.uri).folder;
      return inspectionConfigFor(vscode.workspace.getWorkspaceFolder(selected.uri)||selected);
    },
    workspaceFolder:uri=>uri?.scheme==='jade-source'?source.workspace.projectForUri(uri).folder:vscode.workspace.getWorkspaceFolder(uri),
    sourceContext:selection=>source.workspace.sourceContext(selection),
    openClassSource:selection=>source.workspace.openInspectedClass(selection),
    inspectionTarget:(config,target,output)=>nativeTests.inspectionTarget({user:'',password:'',...config},target,output),
    workingLocation:config=>nativeTests.workingLocation(config)
  });
  source.workspace.beforeOperation=(baselinePreview)=>{if(!baselinePreview)source.workingChanges.invalidateBaseline();return objectExplorer.releaseForOperation();};
  source.classView.bindWorkingInspector(objectExplorer);
  source.workspace.beforeSetup=retainedWorking=>{source.workingChanges.invalidateBaseline();return require('./working-setup-preflight').releaseWorkingConsumers({inspector:objectExplorer,client:nativeTests,projects:source.workspace.projects.values(),retainedWorking});};
  const setup=require('./jox-project-setup').registerJoxProjectSetup(vscode,context,source.workspace,{client:nativeTests,configFor,detect:detectSettings});
  configFor=setup.configFor;
  void setup.onboarding.resume().catch(error=>vscode.window.showErrorMessage(error.message));
  context.subscriptions.push(vscode.commands.registerCommand('jadeNative.discover',detectSettingsCommand));
  const tools=require('./jox-tools').registerJoxTools(vscode,context);
  context.subscriptions.push(objectExplorer.watchInspectionView(tools.view));
  return {...source,objectExplorer,setup,tools};
}

// Retained only while the JOX path is being qualified; the jade-cls backup is
// the recoverable distribution. This path is not registered or initialized.
function activateLegacyCls(context) {
  void require('./legacy-member-tabs').retireLegacyMemberTabs(vscode,context);
  const nativeTests = new CliWorkingSession({entry:path.join(context.extensionPath,'vendor','jade-tools-cli','jade-cli.exe')});
  const language=require('./language-tools').registerLanguageTools(vscode,context,{client:nativeTests});
  for(const name of ['jade-language','mermaid','drawio'])new (require('./ProjectSkillInstaller').ProjectSkillInstaller)({name,bundle:path.join(context.extensionPath,'skills',name),state:context.workspaceState,isTrusted:()=>vscode.workspace.isTrusted===true}).start(vscode,context,language.index);
  require('./navigation').registerNavigation(context,language);
  require('./impact-navigation').registerImpactNavigation(vscode,context,language);
  const classView=require('./class-view').registerClassView(vscode,context,language,{onInstances:row=>objectExplorer?.browseInstances(row)});
  const resolveSource=uri=>resolveJadeSource(vscode,uri,{prepare:resource=>classView.previewController.prepareActiveSource(resource)});
  const diagnostics = vscode.languages.createDiagnosticCollection('jade-native');
  const publishOutput = vscode.window.createOutputChannel('Jade Publish');
  const compileOutput = vscode.window.createOutputChannel('Jade Compile');
  const testOutput = vscode.window.createOutputChannel('Jade Tests');
  activeNativeService = nativeTests;
  const startWorking=(...args)=>nativeTests.startWorking(...args);
  require('./cli-gateway').configure(nativeTests);
  context.subscriptions.push(nativeTests,{dispose:()=>require('./cli-gateway').configure(undefined)});
  let publishing = false,objectExplorer;
  const beforeOperation=async()=>{await objectExplorer?.releaseForOperation();if(!publishing)await nativeTests.release();};
  require('./sidebar').registerSidebar(vscode, context, {
    streamAllSources:folder=>sourcePull.runAll(folder),
    beforeOperation,
    isBusy: () => publishing,
    setBusy: async value => { publishing = value; await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', value); },
    settings: folder => Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key, value]) => [key, expand(value, folder)]))
  });
  const publishChanges = require('./publish-changes').registerPublishChanges(vscode, context, {
    beforeOperation,
    output: publishOutput, isBusy: () => publishing,
    setBusy: async value => { publishing = value; await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', value); },
    settings: folder => Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key, value]) => [key, expand(value, folder)])),
    resolveSource,publishNativeProject: uri => projectTools.publish(false,uri)
  });
  function classConfig(document) {
    if(isManagedProjectPath(document.uri.fsPath))throw Error('Managed .jade files are not workspace source.');
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const settings = Object.fromEntries(Object.entries(defaults(document.uri)).map(([key, value]) => [key, expand(value, folder, document.uri)]));
    let schema = schemaFromSource(document.getText()) || /\bRename\s+Class\s+(\w+)::/i.exec(document.getText())?.[1] || (document.uri.fsPath.toLowerCase().endsWith('.ddx') ? /<schema\b[^>]*\bname="([^"]+)"/.exec(document.getText())?.[1] : undefined);
    if(!schema){let directory=path.dirname(document.uri.fsPath);const root=folder?.uri.fsPath||directory;
      while(directory.length>=root.length){const header=[path.join(directory,'schemaDefinitions.sec'),path.join(path.dirname(directory),path.basename(directory)+'.scm')].find(file=>fs.existsSync(file));if(header){schema=schemaFromSource(fs.readFileSync(header,'utf8'));if(schema)break;}const parent=path.dirname(directory);if(parent===directory)break;directory=parent;}
    }
    const workspaceRoots = [folder?.uri.fsPath || path.dirname(document.uri.fsPath)];
    const config = resolveConfig({ ...settings, schema, program: document.uri.fsPath, workspaceRoots, classFile: true, sourceProperties: true,
      offline: false, run: false });
    // Preserve explicit choices for CLI validation, including invalid empty values.
    if (Object.hasOwn(settings, 'characterSet')) config.characterSet = settings.characterSet;
    const directory = settings.cacheDirectory ? path.resolve(folder?.uri.fsPath || path.dirname(document.uri.fsPath), settings.cacheDirectory)
      : path.join(context.globalStorageUri.fsPath, 'native');
    config.storagePath = directory;
    config.helperPath = settings.cppHelperPath || path.join(context.extensionPath, 'vendor', 'jade-tools-cli', 'native', 'jade-native-helper.exe');
    config.systemSnapshotPath = settings.systemSnapshotPath;
    config.testDependencyScope = settings.testDependencyScope || 'auto';
    config.workingDatabaseDirectory = resolveWorkingDirectory(settings.workingDatabaseDirectory,workspaceRoots[0]);
    config.workingDatabaseGeneration = context.workspaceState.get('jadeNative.workingDatabaseGeneration', 'initial');
    return config;
  }
  function inspectionConfig(document,selectedFolder){
    const folder=selectedFolder||(document?.uri&&vscode.workspace.getWorkspaceFolder(document.uri))||vscode.workspace.workspaceFolders?.[0];
    if(!folder)throw Error('Open a workspace folder and configure its Jade connection.');
    const settings=Object.fromEntries(Object.entries(defaults(document?.uri||folder.uri)).map(([key,value])=>[key,expand(value,folder,document?.uri||folder.uri)]));
    const installPath=settings.installPath||process.env.JADE_INSTALL;if(!installPath)throw Object.assign(Error('Set jadeNative.installPath or use Detect Runtime Settings.'),{code:'JADE_RUNTIME_NOT_CONFIGURED'});
    return {...settings,workingDatabaseDirectory:resolveWorkingDirectory(settings.workingDatabaseDirectory,folder.uri.fsPath),installPath,databasePath:settings.databasePath||path.join(installPath,'system'),iniPath:settings.iniPath||path.join(settings.databasePath||path.join(installPath,'system'),'jade.ini'),server:settings.server||'singleUser',schema:'RootSchema',
      workspaceRoots:[folder.uri.fsPath],storagePath:settings.cacheDirectory?path.resolve(folder.uri.fsPath,settings.cacheDirectory):path.join(context.globalStorageUri.fsPath,'native'),
      workingDatabaseGeneration:context.workspaceState.get('jadeNative.workingDatabaseGeneration','initial')};
  }
  const workspaceInitialization=require('./workspace-initialization').registerWorkspaceInitialization(vscode,context,{client:nativeTests,isBusy:()=>publishing,configFor:folder=>inspectionConfig(undefined,folder),detect:detectSettings,refreshSourceIndex:language.refreshSourceIndex});
  async function refreshCache(config, output = compileOutput, fromDatabase = true) {
    if (!fromDatabase && !config.systemSnapshotPath) throw new Error('Run Jade: Refresh Type Cache to read system metadata from the configured database.');
    output.appendLine(fromDatabase ? 'Refreshing RootSchema system definitions in a read-only database session ...' : 'Importing RootSchema system definitions into external C++ cache ...');
    const result = await startCpp(config, fromDatabase ? 'cache.refresh' : 'cache.import', text => output.append(text)).completion;
    if (!result.passed) throw new Error(result.report?.error || `System cache refresh failed (exit ${result.code}).`);
    output.appendLine(fromDatabase ? 'Database disconnected. System cache refreshed for IntelliSense; compile and test use the native working database.' : 'System cache imported. Workspace source supplies application definitions.');
    return result;
  }
  const workingFiles = (config,options) => require('./compile-inputs').prepareCompileInputs(vscode, config,options);
  function reportDiagnostic(report) {
    if(report.source)diagnostics.delete(vscode.Uri.file(report.source));
    if (report.compiled !== false) return;
    const grouped=new Map();
    for(const entry of report.diagnostics||[report]){const location=diagnosticLocation(entry,report.source);if(!location)continue;if(!grouped.has(location.source))grouped.set(location.source,[]);grouped.get(location.source).push({entry,location});}
    for(const [source,entries]of grouped){const uri=vscode.Uri.file(source);diagnostics.set(uri,entries.map(({entry,location})=>{
      const line=location.line-1,column=location.column-1;
      const document = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      const end = document && line < document.lineCount ? Math.min(document.lineAt(line).text.length, column + Math.max(1, entry.error_length || 1)) : column + 1;
      const diagnostic = new vscode.Diagnostic(new vscode.Range(line, column, line, Math.max(column, end)), entry.message || 'Jade compilation failed.', vscode.DiagnosticSeverity.Error);
      diagnostic.code = entry.compiler_error;
      diagnostic.source = 'Jade';
      return diagnostic;
    }));}
  }
  const debugTests=require('./test-debug').registerTestDebugging(vscode,context);
  const testing = require('./testing').registerTesting(vscode, context, (...args) =>
    vscode.commands.executeCommand('jadeNative.executeLocalTests', ...args), language.index,debugTests);
  const sourcePull=require('./SourcePullController').registerSourcePull(vscode,context,{
    service:nativeTests,index:language.index,testing,classView,beforeOperation,
    refreshUnknownScope:destination=>require('./source-index-scope').queueSourceIndexScope(vscode,language.index,destination),
    prepareSource:uri=>classView.previewController.prepareSourcePull(uri),
    pendingSources:{hasPending:file=>classView.previewController.hasPendingSource(vscode.Uri.file(file)),
      hasPendingArtifact:(artifact,projectId)=>classView.previewController.hasPendingArtifact(artifact,projectId),
      onDidChange:listener=>classView.previewController.onDidChangePendingSource(event=>listener({path:vscode.Uri.parse(event.uri).fsPath,pending:event.pending,artifact:event.artifact,projectId:event.projectId}))},
    isBusy:()=>publishing,
    setBusy:async value=>{publishing=value;await vscode.commands.executeCommand('setContext','jadeNative.publishing',value);},
    settings:folder=>Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key,value])=>[key,expand(value,folder)]))
  });
  require('./verify-tests').registerVerifyTests(vscode,context,{
    beforeOperation,
    testing,output:testOutput,isBusy:()=>publishing,
    setBusy:async value=>{publishing=value;await vscode.commands.executeCommand('setContext','jadeNative.publishing',value);},
    settings:folder=>Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key,value])=>[key,expand(value,folder)]))
  });
  const projectTools=require('./project-tools').registerProjectTools(vscode,context,{
    service:nativeTests,beforeOperation,resolveSource,
    hasPendingSource:file=>classView.previewController.hasPendingSource(vscode.Uri.file(file)),
    prepareWorking:(config,output)=>nativeTests.prepareWorking(config,output),
    config:classConfig,output:publishOutput,isBusy:()=>publishing,
    setBusy:async value=>{publishing=value;await vscode.commands.executeCommand('setContext','jadeNative.publishing',value);},
    settings:folder=>Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key,value])=>[key,expand(value,folder)]))
  });
  require('./collection-designer').registerCollections(vscode,context);
  require('./creation-designer').registerCreationDesigner(vscode,context,{
    settings:folder=>Object.fromEntries(Object.entries(defaults(folder.uri)).map(([key,value])=>[key,expand(value,folder)]))
  });
  require('./application-debug-ui').registerApplicationDebug(vscode,context);
  require('./debugger').registerDebugger(vscode,context,{
    beforeOperation,resolveSource,config:classConfig,workingFiles,startWorking,reportDiagnostic,prepareWorking:(config,output)=>nativeTests.prepareWorking(config,output),isBusy:()=>publishing,
    setBusy:async value=>{publishing=value;await vscode.commands.executeCommand('setContext','jadeNative.publishing',value);}
  });
  objectExplorer=require('./object-explorer').registerObjectExplorer(vscode,context,{
    config:inspectionConfig,client:nativeTests,isBusy:()=>publishing,
    pullSource:({projectRoot}={})=>{
      if(!projectRoot)throw Error('Choose the originating project before pulling source.');
      return vscode.commands.executeCommand('jadeNative.extractAllSources',vscode.Uri.file(projectRoot));
    },
    sourceContext:async({projectRoot,schema,className})=>{
      await language.index.ready();await language.index.flush();
      const entries=(language.index.project.groups.get(schema+'::'+className)||[]).filter(entry=>!projectRoot||vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(entry.model.uri))?.uri.fsPath===projectRoot);
      const complete=entries.filter(entry=>!entry.cls.partial),files=[...new Set(entries.map(entry=>entry.model.uri))];
      if(!entries.length)return {available:false,reason:'No matching workspace source is indexed. Runtime values remain available.'};
      if(complete.length>1||!complete.length&&files.length!==1)return {available:false,reason:'Workspace source ownership is ambiguous. Runtime values remain available.'};
      const file=(complete[0]||entries[0]).model.uri,contributing=new Set(files);
      return {available:true,file,dirty:vscode.workspace.textDocuments.some(document=>contributing.has(document.uri.toString())&&document.isDirty)};
    },
    inspectionTarget:(config,selection,output)=>nativeTests.inspectionTarget(config,selection,output),workingLocation:config=>nativeTests.workingLocation(config)
  });
  const onboarding=require('./workspace-onboarding').registerWorkspaceOnboarding(vscode,context,{
    initialize:workspaceInitialization.initialize,
    targets:async folder=>{const config=inspectionConfig(undefined,folder);return{config,working:await nativeTests.workingLocation(config)};},
    extract:resource=>vscode.commands.executeCommand('jadeNative.extractAllSources',resource),
    syncWorkingSources:(folder,reviewed)=>sourcePull.runWorkingSync(folder,reviewed),
    connectWorking:(folder,reviewed)=>objectExplorer.connectWorkingProject(folder.uri.fsPath,reviewed)
  });
  void onboarding.resume().catch(error=>vscode.window.showErrorMessage(error.message));
  const workspaceOperationGuard=new (require('./WorkspaceOperationGuard').WorkspaceOperationGuard)({
    isBusy:()=>publishing,
    claim:value=>{publishing=value;},
    updateContext:value=>vscode.commands.executeCommand('setContext','jadeNative.publishing',value)
  });
  const baselineVerification=require('./working-baseline-verification').registerWorkingBaselineVerification(vscode,context,{
    client:nativeTests,configFor:folder=>inspectionConfig(undefined,folder),
    beforeOperation:()=>workspaceOperationGuard.acquire(),
    afterOperation:lease=>workspaceOperationGuard.release(lease)
  });
  const workspaces=require('./jade-workspaces').registerWorkspaces(vscode,context,{
    client:nativeTests,prepareSource:language.ensureSourceIndex,
    configFor:(_document,scope)=>inspectionConfig({uri:scope.configurationResource},scope.folder),
    schemaChoices:async scope=>{
      await language.index.ready();await language.index.flush();const schemas=new Map();
      for(const model of language.index.project.models.values())if(model.schema&&vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(model.uri))?.uri.toString()===scope.folder.uri.toString())schemas.set(model.schema,{name:model.schema,parent:model.parentSchema});
      return [...schemas.values()].sort((a,b)=>a.name.localeCompare(b.name));
    },
    beforeOperation:()=>workspaceOperationGuard.acquire(),
    afterOperation:lease=>workspaceOperationGuard.release(lease)
  });
  language.setWorkspaceSchemaResolver(workspaces.schemaFor);
  language.setWorkspaceResourceResolver(workspaces.resourceFor);
  require('./compile-commands').registerCompileCommands(vscode, context, {
    beforeOperation: async () => {},
    isBusy: () => publishing,
    setBusy: async value => { publishing = value; await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', value); },
    resolveSource,classConfig,ensureSourceIndex:language.ensureSourceIndex, workingFiles:config=>workingFiles(config,{discover:false}), startWorking, nativeTests, output: compileOutput, diagnostics, reportDiagnostic
  });
  context.subscriptions.push(diagnostics, publishOutput, compileOutput, testOutput,
    vscode.commands.registerCommand('jadeNative.disconnectTestRunner',async()=>{if(publishing)throw Error('Wait for the current Jade operation or cancel it first.');await nativeTests.release();testOutput.appendLine('Native test connection closed.');}),
    vscode.commands.registerCommand('jadeNative.refreshTests', async () => {
      await testing.discover(true);
      const summary=testing.summary?.();
      if(summary)testOutput.appendLine(`Discovered ${summary.tests} test(s) in ${summary.files.length} CLS file(s).`);
      return summary;
    }),
    vscode.commands.registerCommand('jadeNative.runLocalTests', async (uri, method) => {
      try { const document=await resolveSource(uri);if(!document)throw Error('Open a saved CLS test class.');return await testing.runFile(document.uri, method); }
      catch (error) {
        testOutput.appendLine(error.message); testOutput.show(true);
        void vscode.window.showErrorMessage(error.message);
        return { passed: false, error: error.message };
      }
    }),
    vscode.languages.registerCodeLensProvider({ language: 'jade-nz', scheme: 'file', pattern: '**/*.cls' }, {
      provideCodeLenses(document) {
        return testLenses(document.getText()).map(entry => new vscode.CodeLens(
          new vscode.Range(document.positionAt(entry.offset), document.positionAt(entry.offset)),
          { title: entry.method ? 'Run Local Test' : 'Run Local Tests', command: 'jadeNative.runLocalTests', arguments: [document.uri, entry.method] }));
      }
    }),
    vscode.commands.registerCommand('jadeNative.executeLocalTests', async (uri, method, testCancellation, outputObserver) => {
      const started = Date.now();
      const stage = message => {
        const text = message + ' (' + (Date.now() - started) + ' ms elapsed).';
        testOutput.appendLine(text); outputObserver?.(text + '\n');
      };
      if (!publishing) testOutput.clear();
      testOutput.show(true);
      stage('Resolving selected test source');
      const document = await resolveSource(uri);
      if (publishing) {
        const message = 'Local tests were not started. Wait for the current Jade operation or cancel it first.';
        testOutput.appendLine(message); testOutput.show(true); outputObserver?.(message + '\n');
        void vscode.window.showErrorMessage(message);
        return { passed: false, code: 2, report: { source: document?.uri.fsPath, tests_completed: false, cleanup_complete: false, results: [], error: message } };
      }
      publishing = true;
      try {
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', true);
        if (!document || document.uri.scheme !== 'file' || !/\.cls$/i.test(document.uri.fsPath)) throw new Error('Open a saved CLS test class.');
        if (document.isDirty && !await document.save()) throw new Error('Save the test file before running.');
        stage('Preparing local test configuration');
        const config = classConfig(document);
        diagnostics.delete(document.uri);
        testOutput.appendLine(`Running local tests from ${path.basename(config.program)} (no publish).`);
        testOutput.appendLine('Native Jade compiles and runs workspace source in an isolated working database. The configured publish target is not updated.');
        stage('Saving local test sources');
        await workingFiles(config,{discover:false});
        await language.ensureSourceIndex(config,stage,testCancellation);
        if(testCancellation?.isCancellationRequested)return{passed:false,code:130,cancelled:true,report:{error:'Local test run cancelled before native execution.',tests_completed:false,results:[]}};
        stage('Waiting for native compilation and test results');
        const operation = startWorking({...config, methods: method,testSession:nativeTests}, 'test.run', text => {
          testOutput.append(text); outputObserver?.(text);
        });
        const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Running local Jade tests', cancellable: true }, async (_, cancellation) => {
          const subscription = cancellation.onCancellationRequested(() => operation.stop());
          const testingSubscription = testCancellation?.onCancellationRequested(() => operation.stop());
          if (testCancellation?.isCancellationRequested) operation.stop();
          try { return await operation.completion; } finally { subscription.dispose(); testingSubscription?.dispose(); }
        });
        stage('Native test operation returned');
        if (result.report?.diagnostics) {
          const grouped = new Map();
          for (const entry of result.report.diagnostics) {
            const source = entry.source || config.program;
            if (!grouped.has(source)) grouped.set(source, []);
            grouped.get(source).push(entry);
          }
          for (const [source, entries] of grouped) reportDiagnostic({ source, compiled: false, diagnostics: entries });
          for(const diagnostic of result.report.diagnostics)for(const line of diagnosticLines(diagnostic))testOutput.appendLine(line);
        }
        if (result.cancelled) testOutput.appendLine('Test run cancelled; results are incomplete.');
        else if (result.timedOut) testOutput.appendLine('Test run timed out; results are incomplete. Adjust jadeNative.testTimeoutSeconds if needed.');
        else if (result.report?.tests_completed) {
          testOutput.appendLine(`Selected ${result.report.tests_selected} test method(s); native runner reported ${result.report.failures} failure(s).`);
          testOutput.appendLine(result.passed ? 'Local test run passed.' : 'Local test run failed.');
          if (result.report.cleanup_errors?.length) testOutput.appendLine(result.report.cleanup_errors.join('\n'));
        } else testOutput.appendLine(`Tests did not complete: ${result.report?.error || 'No valid result received from the native worker.'}`);
        testOutput.appendLine(`TestExitCode=${result.code}`);
        if (result.passed) void vscode.window.showInformationMessage('Local Jade test run passed.');
        else if (!result.cancelled) void vscode.window.showErrorMessage('Local Jade test run failed. See Jade Tests output.');
        return result;
      } catch (error) {
        testOutput.appendLine(error.message); testOutput.show(true);
        void vscode.window.showErrorMessage(error.message);
        return error.result||{ passed: false, error: error.message };
      } finally {
        publishing = false;
        stage('Releasing local test UI state');
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', false);
        stage('Local test UI state released');
      }
    }),
    vscode.commands.registerCommand('jadeNative.refreshTypeCache', async uri => {
      const document = await resolveSource(uri);
      await beforeOperation();
      if (publishing) { void vscode.window.showErrorMessage('A Jade compile, publish or refresh is already running.'); return; }
      publishing = true;
      try {
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', true);
        if (!document || document.uri.scheme !== 'file' || !/\.cls$/i.test(document.uri.fsPath)) throw new Error('Open a CLS file to select the schema to cache.');
        const config = classConfig(document);
        compileOutput.clear(); compileOutput.show(true);
        return await refreshCache(config);
      } catch (error) {
        compileOutput.appendLine(error.message); compileOutput.show(true);
        void vscode.window.showErrorMessage(error.message);
        return { passed: false, error: error.message };
      } finally {
        publishing = false;
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', false);
      }
    }),
    vscode.commands.registerCommand('jadeNative.publishClass', async uri => {
      let document;
      try{document=await resolveSource(uri);}catch(error){publishOutput.appendLine(error.message);publishOutput.show(true);void vscode.window.showErrorMessage(error.message);return {success:false,error:error.message};}
      await beforeOperation();
      if(/\.(scm|sec|ddx|jcf)$/i.test(document?.uri.fsPath||''))return vscode.commands.executeCommand('jadeNative.publishWorkspace',document.uri);
      const activeFolder=document&&vscode.workspace.getWorkspaceFolder(document.uri);
      if(activeFolder&&(await require('./native-project').scanProject(activeFolder.uri.fsPath)).migrations.length)return vscode.commands.executeCommand('jadeNative.publishWorkspace',document.uri);
      if (publishing) { await vscode.window.showErrorMessage('A Jade class publish is already running.'); return; }
      publishing = true;
      try {
        if (process.platform !== 'win32') throw new Error('Jade class publishing requires Windows.');
        if (!document || document.uri.scheme !== 'file' || !/\.cls$/i.test(document.uri.fsPath)) throw new Error('Open a saved .cls class file to publish.');
        if (document.isDirty && !await document.save()) throw new Error('The class file could not be saved; nothing was published.');
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        const settings = Object.fromEntries(Object.entries(defaults(document.uri)).map(([key, value]) => [key, expand(value, folder, document.uri)]));
        const config = resolvePublishConfig({ ...settings, program: document.uri.fsPath });
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', true);
        const confirmation = await vscode.window.showWarningMessage(
          `Update the Jade base with ${path.basename(config.source)}?`,
          { modal: true, detail: `Schema: ${config.schema}\nDatabase: ${config.databasePath}\nClass file: ${config.source}\n\nPublishing loads and saves this class and its source in the selected database.` },
          'Update Jade Base'
        );
        if (confirmation !== 'Update Jade Base') {
          publishOutput.appendLine('Publish cancelled. The Jade database was not updated.');
          return { success: false, cancelled: true };
        }
        publishOutput.clear();
        publishOutput.show(true);
        publishOutput.appendLine(`Publishing ${path.basename(config.source)} to ${config.schema} (${config.databasePath}) ...`);
        const publishedHash = require('./publish-changes').digest(fs.readFileSync(config.source));
        const result = await startPublish(config, text => publishOutput.append(text)).completion;
        publishOutput.appendLine(`LoaderExitCode=${result.code}`);
        if (result.success) {
          await publishChanges.recordPublished(config, publishedHash);
          diagnostics.delete(document.uri);
          void vscode.window.showInformationMessage(`Published ${path.basename(config.source)} to ${config.schema}.`);
        } else if (result.publishedWithErrors) {
          void vscode.window.showErrorMessage(`Loaded ${path.basename(config.source)} into ${config.schema} with compilation errors. See Jade Publish output.`);
        } else {
          void vscode.window.showErrorMessage(`Jade class publish failed (exit ${result.code}). See Jade Publish output.`);
        }
        return { ...result, source: config.source, schema: config.schema, databasePath: config.databasePath };
      } catch (error) {
        publishOutput.appendLine(`Publish failed: ${error.message}`);
        publishOutput.show(true);
        void vscode.window.showErrorMessage(error.message);
        return { success: false, error: error.message };
      } finally {
        publishing = false;
        await vscode.commands.executeCommand('setContext', 'jadeNative.publishing', false);
      }
    }),
    vscode.commands.registerCommand('jadeNative.recreateWorkingDatabase', async uri => {
      const document=await resolveSource(uri);
      if(!publishing)await nativeTests.release();
      await beforeOperation();
      if(publishing)throw new Error('A Jade operation is already running.');
      if(!document)throw new Error('Open a CLS file first.');
      const config=classConfig(document);
      if(config.workingDatabaseDirectory)throw new Error('Choose a new empty jadeNative.workingDatabaseDirectory to recreate a custom working base. The previous base is retained.');
      await context.workspaceState.update('jadeNative.workingDatabaseGeneration',require('node:crypto').randomUUID());
      compileOutput.appendLine('A fresh native working database will be created on the next compile or test. The previous working base is retained.');compileOutput.show(true);
    }),
    vscode.commands.registerCommand('jadeNative.showWorkingDatabase', async uri => {
      const document=await resolveSource(uri);
      if(!document)throw new Error('Open a CLS file first.');
      const config=classConfig(document),location=await nativeTests.workingLocation(config);
      if(!fs.existsSync(location.root))throw new Error('Compile or run tests first to create the working database.');
      await vscode.commands.executeCommand('revealFileInOS',vscode.Uri.file(location.databasePath));
    }),
    vscode.commands.registerCommand('jadeNative.discover', detectSettingsCommand),
    vscode.commands.registerCommand('jadeNative.checkFile', () => vscode.commands.executeCommand('jadeNative.compileClass'))
  );
  return {classView,objectExplorer,testing,nativeTests,workspaces,sourcePull,onboarding};
}

function deactivate(){return activeNativeService?.dispose();}
module.exports = { activate, deactivate };
