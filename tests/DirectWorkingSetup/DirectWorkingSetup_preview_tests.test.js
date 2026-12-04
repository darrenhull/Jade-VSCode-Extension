'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {registerJoxProjectSetup}=require('../../extension/src/jox-project-setup');
function fixture(t,{nested=false,sourceBacked=false,network=false,ambiguous=false,remembered=false,accepted=false,missingProfile=false,complete=false,withoutProject=false,nativeStoragePath,stock=false,requireStock=false,deploymentProvider=stock?'stock':undefined,detect=async()=>assert.fail('Existing detected Working settings need no seed or detection')}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'jade-root-checkout-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const uri=p=>({scheme:'file',fsPath:p,toString:()=>pathToFileURL(p).href}),folder={name:'Checkout',uri:uri(root)},calls=[],warnings=[],state=new Map();
 fs.mkdirSync(path.join(root,'.git'));const source=path.join(root,...(nested?['sources','schemas']:['schemas']),'Demo','types');fs.mkdirSync(source,{recursive:true});const file=path.join(source,'Fish.jox');fs.writeFileSync(file,'saved JOX');
 const project=withoutProject?{}:{sourceFormat:'jox',...(ambiguous?{}:{connection:'existing'}),...(sourceBacked?{workingMode:'source-backed'}:{})};if(!withoutProject)fs.writeFileSync(path.join(root,'jade.json'),JSON.stringify(project));
 if(remembered){fs.unlinkSync(path.join(root,'jade.json'));state.set('jadeNative.acceptedGitFirstCheckouts',[folder.uri.toString()]);state.set('jadeNative.detectedCheckoutRuntimes',{[folder.uri.toString()]:{installPath:'C:/Old',workingSeedDirectory:'C:/OldSeed'}});}
 const configured={installPath:'C:/Jade',databasePath:network?'Z:/Working':'C:/Working/system',iniPath:'C:/Working/jade.ini',server:'singleUser'};
 const profileDefaults={...configured,...(nativeStoragePath?{storagePath:nativeStoragePath}:{})};let profileMissing=missingProfile,workingIdentity='reviewed-direct';
 const connection={closed:false},flags={id:'jox',catalogue:true,initialization:true,checkoutInitialization:false,sync:true,reviewedWorkingSync:true,...(stock?{initialization:false,sync:false,stockJadeGitSetup:true}:{})};
 const client={client:connection,connect(){return this.client;},sourceCapabilities:async config=>{calls.push({command:'capability',config});return{sourceSemantic:{format:1,providers:[flags]}};},request(command,args){
  calls.push({command,args,profileAtRequest:state.get("jadeNative.connectionProfile:"+folder.uri.toString())});let value;
  if(command==='prepare'){
   if(profileMissing)return{promise:Promise.resolve({passed:false,code:2,report:{error:"Unknown Jade connection profile 'existing'. Run jade-cli init --profile existing."}})};
   if(ambiguous&&!args.argv.includes('--profile'))return{promise:Promise.resolve({passed:false,code:2,report:{error:'Multiple Jade connection profiles are available (first, second). Choose --profile <name>; no interactive prompt is available.'}})};
   value={passed:true,code:0,prepared:{config:{...profileDefaults,...configured,...project,workingMode:sourceBacked?'source-backed':'source-backed',...(ambiguous?{connection:'second'}:{})},configFile:fs.existsSync(path.join(root,'jade.json'))?path.join(root,'jade.json'):null}};
  }else if(command==='working.initialize'){
 const sourceSnapshot={provider:'jox',projectId:'direct-source',generation:'generation',snapshotHash:'a'.repeat(64)};
 value={passed:true,code:0,body:{sourceSnapshot,projectRoot:folder.uri.toString(),sourceRoots:args.config.workspaceRoots.map(p=>uri(path.resolve(root,p)).toString()),capabilities:flags,deploymentProvider,working:{identity:workingIdentity,root:path.join(root,'.jade','operations'),workingMode:'existing',databasePath:args.config.databasePath},sourceAuthority:'checkout',report:{workingPrepared:true,publicationEstablished:true,extracted:false}}};
 }else if(command==='source.semantic.closeProject')value={passed:true,code:0,body:{}};
 else if(command==='working.location'){
   if(network)return{promise:Promise.resolve({passed:false,code:2,report:{error:'Existing Working requires local fixed storage'}})};
   value={passed:true,code:0,body:{checkoutConfigured:true,workingMode:'existing',workingState:'new',deploymentProvider,working:{identity:workingIdentity,root:path.join(root,'.jade','operations'),databasePath:args.config.databasePath,installPath:args.config.installPath},sourceRoots:args.config.workspaceRoots.map(value=>uri(path.resolve(root,value)).toString())}};
   }else if(command==='cli'){
 if(missingProfile&&args.argv.includes('--install')){profileMissing=false;value={passed:true,code:0,created:false,connection:'existing',git:{root,initialized:false,reused:true,ignoreEnsured:true}};}
 else value={passed:false,code:2,report:{error:missingProfile?"Unknown Jade connection profile 'existing'. Run jade-cli init --profile existing.":'Explicit Source-backed initialization selected'}};
 }
  else assert.fail('Unexpected source/database operation '+command);
  return{promise:Promise.resolve(value)};
 }};
 client.fork=()=>({...client,client:{closed:false},connect(){return this.client;},async dispose(){this.disposed=true;}});
 const firstJox=directory=>{if(!fs.existsSync(directory))return;for(const entry of fs.readdirSync(directory,{withFileTypes:true})){const child=path.join(directory,entry.name);if(entry.isDirectory()){const found=firstJox(child);if(found)return found;}else if(entry.name.toLowerCase().endsWith('.jox'))return child;}};
 const commands=new Map(),vscode={EventEmitter:class{constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}},RelativePattern:class{constructor(base,pattern){this.base=base;this.pattern=pattern;}},Uri:{file:uri},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[folder],getWorkspaceFolder:()=>folder,textDocuments:[],findFiles:async(pattern,exclude,limit)=>{calls.push({command:'find',pattern,exclude,limit});const found=firstJox(pattern.pattern.startsWith('schemas/')?path.join(pattern.base.fsPath,'schemas'):pattern.base.fsPath);return found?[uri(found)]:[];}},
  extensions:{getExtension:()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({})})})})},commands:{registerCommand:(name,fn)=>{commands.set(name,fn);return{dispose(){}};},executeCommand:async()=>{}},window:{createOutputChannel:()=>({show(){},append(){},appendLine(){},dispose(){}}),withProgress:async(_o,fn)=>fn({report(){}}),showWarningMessage:async(message,options,...actions)=>{warnings.push({message,...options});return complete||missingProfile&&(/profile.*missing|Create this project/.test(message))?actions[0]:undefined;},showQuickPick:async rows=>rows.find(row=>row.profile==='second'),showErrorMessage:async()=>{},showInformationMessage:async()=>{}}};
 const settings=new Map(),settingUpdates=[];
 vscode.ConfigurationTarget={WorkspaceFolder:3};
 vscode.workspace.getConfiguration=()=>({get:key=>settings.get(key),inspect:key=>({workspaceFolderValue:settings.get(key)}),update:async(key,value,target)=>{settingUpdates.push([key,value,target]);settings.set(key,value);}});
 if(accepted)state.set('jadeNative.acceptedGitFirstProjectFiles',{[folder.uri.toString()]:{file:path.join(root,'jade.json'),fingerprint:require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,'jade.json'))).digest('hex'),defaults:{...configured,connection:'existing',sourceFormat:'jox',workingMode:'existing',workspaceRoots:[root]}}});
 const context={extension:{packageJSON:{jadeNative:{requireStockJadeGitSetup:requireStock}}},subscriptions:[],workspaceState:{get:(k,d)=>state.get(k)??d,update:async(k,v)=>state.set(k,v)},globalState:{get(){},update:async()=>{}}},workspace=complete?new (require('../../extension/src/NativeSourceWorkspace').NativeSourceWorkspace)({vscode,client,configFor:()=>configured}):{projects:new Map(),pendingChanges:new Map()};
 if(complete){workspace.refresh=async()=>{};workspace.observeSources=()=>{};workspace.project(folder);}
 const setup=registerJoxProjectSetup(vscode,context,workspace,{client,configFor:()=>configured,detect});
 return{root,folder,file,calls,warnings,setup,state,configured,settings,settingUpdates,vscode,workspace,client,setWorkingIdentity:value=>{workingIdentity=value;},restart:()=>registerJoxProjectSetup(vscode,context,{projects:new Map(),pendingChanges:new Map()},{client,configFor:()=>configured,detect:async()=>assert.fail('No new runtime selection')})};
}
for(const nested of [false,true])test('saved '+(nested?'nested sources':'root schemas')+' checkout previews direct Working without extraction or a seed',async t=>{
 const f=fixture(t,{nested});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const target=f.calls.find(c=>c.command==='working.location');assert.equal(target.args.config.workingMode,'existing');assert.equal(target.args.config.databasePath,f.configured.databasePath);assert.deepEqual(target.args.config.workspaceRoots,[nested?path.join(f.root,'sources'):f.root]);assert.equal(target.args.config.schemaPath,nested?'sources/schemas':'schemas');assert.equal(target.args.config.workingSeedDirectory,undefined);assert.match(f.warnings[0].detail,/Working-only changes.*overwritten/);assert.match(f.warnings[0].detail,/No backup, extraction or second database/);assert(!f.calls.some(c=>c.command==='cli'||/extract|backup/.test(c.command)));const scan=f.calls.find(c=>c.command==='find');assert.equal(scan.pattern.pattern,'**/*.[jJ][oO][xX]');assert.match(scan.exclude,/.jade/);assert.equal(scan.limit,1);assert.equal(fs.readFileSync(f.file,'utf8'),'saved JOX');
});
test('explicit Source-backed project retains its separate opt-in initializer',async t=>{const f=fixture(t,{sourceBacked:true});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert(f.calls.some(c=>c.command==='cli'));assert(!f.calls.some(c=>c.command==='working.location'&&c.args.checkoutOnly));});
test('mapped network drive refusal is actionable before confirmation or sync',async t=>{const f=fixture(t,{network:true});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/locally available/);assert.match(result.error,/Z:\/Working/);assert.equal(f.warnings.length,0);});
test('ambiguous profiles use QuickPick and carry the exact selected profile into direct discovery',async t=>{const f=fixture(t,{ambiguous:true});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const retry=f.calls.filter(c=>c.command==='prepare').at(-1);assert.deepEqual(retry.args.argv.slice(0,2),['--profile','second']);assert.equal(f.calls.find(c=>c.command==='working.location').args.config.connection,'second','The selected workspace profile reaches all native stages');assert.equal(f.state.get('jadeNative.connectionProfile:'+f.folder.uri.toString()),undefined,'Cancelling review must not change the active profile');});
test('UNC checkout/database paths are refused without a native Working request',async t=>{const f=fixture(t);f.configured.databasePath=path.win32.sep.repeat(2)+'server'+path.win32.sep+'Working';const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/Network path/);assert(!f.calls.some(c=>c.command==='working.location'));});
test('a locally available OneDrive name is not rejected as a network path',async t=>{const f=fixture(t);f.configured.databasePath='C:/Users/example/OneDrive/Working';const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert(f.calls.some(c=>c.command==='working.location'));});
test('a valid project profile resolves runtime before any Detect Runtime Settings prompt',async t=>{const f=fixture(t);delete f.configured.installPath;delete f.configured.databasePath;delete f.configured.iniPath;const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const target=f.calls.find(c=>c.command==='working.location');assert.equal(target.args.config.databasePath,'C:/Working/system');assert.equal(target.args.config.connection,'existing');});
test('a configured workspace installation takes precedence when Working discovery still needs a database',async t=>{
 let detected;
 const f=fixture(t,{detect:async(_resource,_token,options)=>{detected=options;}});
 f.configured.installPath='C:/WorkspaceJade';
 delete f.configured.databasePath;
 const request=f.client.request;
 f.client.request=function(command,args,...rest){
  if(command==='prepare')return{promise:Promise.resolve({passed:false,code:2,report:{error:'databasePath is required'}})};
  return request.call(this,command,args,...rest);
 };
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).cancelled,true);
 assert.equal(detected.resolved.installPath,'C:/WorkspaceJade');
 assert(!f.calls.some(call=>call.command==='working.initialize'));
});

for(const changedDuringSelection of [false,true])test('Setup '+(changedDuringSelection?'rejects other changes while saving an installation':'keeps the selected installation after deployment fails'),async t=>{
 let f,commits=0;
 const profileKey=()=> 'jadeNative.connectionProfile:'+f.folder.uri.toString();
 f=fixture(t,{complete:true,ambiguous:true,detect:async()=>{
  f.configured.installPath='C:/NewJade';
  if(changedDuringSelection)f.configured.iniPath='C:/UserChanged/jade.ini';
  return {savedInstallPath:'C:/NewJade',settings:{installPath:'C:/NewJade',databasePath:'C:/Working/system',iniPath:'C:/Working/jade.ini',server:'singleUser'},commit:async()=>commits++,rollback:async()=>{}};
 }});
 for(const key of ['installPath','databasePath'])delete f.configured[key];
 const request=f.client.request;
 f.client.request=function(command,args,...rest){
  if(command==='prepare'&&!args.argv.includes('--database'))return{promise:Promise.resolve({passed:false,code:2,report:{error:'databasePath is required'}})};
  if(command==='working.initialize'){
   const attempted=request.call(this,command,args,...rest);
   assert.equal(f.configured.installPath,'C:/NewJade');
   return{...attempted,promise:Promise.resolve({passed:false,code:2,report:{error:'Synthetic deployment failure'}})};
  }
  return request.call(this,command,args,...rest);
 };
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.passed,false,JSON.stringify(result));
 assert.match(result.error,changedDuringSelection?/settings changed/i:/Synthetic deployment failure/);
 assert.equal(f.configured.installPath,'C:/NewJade');
 assert.equal(f.configured.databasePath,undefined);
 assert.equal(f.state.get(profileKey()),undefined);
 assert.equal(commits,0);
 assert.equal(f.calls.some(call=>call.command==='working.initialize'),!changedDuringSelection);
});
test('new project connection wins over a remembered workspace profile before discovery',async t=>{const f=fixture(t);f.state.set('jadeNative.connectionProfile:'+f.folder.uri.toString(),'remembered');const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(f.calls.find(c=>c.command==='prepare').args.argv[1],'existing');assert.equal(f.calls.find(c=>c.command==='working.location').args.config.connection,'existing');assert.notEqual(f.setup.configFor(f.folder).connection,'remembered','Implicit project discovery must not be overridden by remembered state');});
test('remembered configless seeded selection migrates through direct Working review',async t=>{const f=fixture(t,{remembered:true});assert.equal(f.setup.configFor(f.folder).workingMode,'git-first');const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const target=f.calls.find(c=>c.command==='working.location');assert.equal(target.args.config.workingMode,'existing');assert.equal(target.args.config.workingSeedDirectory,undefined);assert.equal(target.args.config.databasePath,'C:/Working/system');});
test('canonical schemas root wins over an example returned first by file search',async t=>{const f=fixture(t),example=path.join(f.root,'examples','schemas','Example.jox');fs.mkdirSync(path.dirname(example),{recursive:true});fs.writeFileSync(example,'example');f.vscode.workspace.findFiles=async pattern=>[{fsPath:pattern.pattern.startsWith('schemas/')?f.file:example}];const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[f.root]);});
test('multiple canonical source layouts require an explicit root choice',async t=>{const f=fixture(t),nested=path.join(f.root,'sources');fs.mkdirSync(path.join(nested,'schemas'),{recursive:true});fs.writeFileSync(path.join(nested,'schemas','Other.jox'),'saved JOX');let asked=false;f.vscode.window.showQuickPick=async rows=>{asked=true;return rows.find(row=>row.sourceRoot===nested);};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(asked,true);assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[nested]);});
test('a chosen saved JOX root is remembered before deployment and bypasses both source pickers on retry',async t=>{
 const f=fixture(t,{complete:true}),nested=path.join(f.root,'sources');
 fs.mkdirSync(path.join(nested,'schemas'),{recursive:true});
 fs.writeFileSync(path.join(nested,'schemas','Other.jox'),'saved JOX');
 let pickerCount=0;
 f.vscode.window.showQuickPick=async rows=>{pickerCount++;return rows.find(row=>row.sourceRoot===nested);};
 const request=f.client.request;
 f.client.request=function(command,args,...rest){
  if(command==='working.initialize'){
   const attempted=request.call(this,command,args,...rest);
   assert.deepEqual(f.settingUpdates,[['savedSourceRoot','sources',3]]);
   return{...attempted,promise:Promise.resolve({passed:false,code:2,report:{error:'Synthetic source deployment failure'}})};
  }
  return request.call(this,command,args,...rest);
 };
 const failed=await f.setup.onboarding.setup(f.folder.uri);
 assert.match(failed.error,/Synthetic source deployment failure/);
 assert.equal(f.state.has('jadeNative.acceptedGitFirstProjectFiles'),false);
 f.vscode.window.showWarningMessage=async()=>undefined;
 const retry=await f.restart().onboarding.setup();
 assert.equal(retry.cancelled,true,JSON.stringify(retry));
 assert.equal(pickerCount,1);
 assert.deepEqual(f.calls.filter(call=>call.command==='working.location').at(-1).args.config.workspaceRoots,[nested]);
});
test('a missing saved source preference prompts again, and explicit project roots take precedence',async t=>{
 const f=fixture(t),nested=path.join(f.root,'sources');
 fs.mkdirSync(path.join(nested,'schemas'),{recursive:true});
 fs.writeFileSync(path.join(nested,'schemas','Other.jox'),'saved JOX');
 f.settings.set('savedSourceRoot','moved');
 let prompts=0;
 f.vscode.window.showQuickPick=async rows=>{prompts++;return rows.find(row=>row.sourceRoot===nested);};
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).cancelled,true);
 assert.deepEqual(f.settingUpdates,[['savedSourceRoot','sources',3]]);
 fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',workspaceRoots:['.']}));
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).cancelled,true);
 assert.equal(prompts,1);
 assert.deepEqual(f.calls.filter(call=>call.command==='working.location').at(-1).args.config.workspaceRoots,[f.root]);
});
test('source selection preserves a concurrent saved-root edit and stops before Working review',async t=>{
 const f=fixture(t),nested=path.join(f.root,'sources');
 fs.mkdirSync(path.join(nested,'schemas'),{recursive:true});
 fs.writeFileSync(path.join(nested,'schemas','Other.jox'),'saved JOX');
 f.vscode.window.showQuickPick=async rows=>{
  f.settings.set('savedSourceRoot','user-edited');
  return rows.find(row=>row.sourceRoot===nested);
 };
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.match(result.error,/saved source settings changed/i);
 assert.equal(f.settings.get('savedSourceRoot'),'user-edited');
 assert.deepEqual(f.settingUpdates,[]);
 assert(!f.calls.some(call=>call.command==='working.location'||call.command==='working.initialize'));
});
test('Browse from a stale source preference cannot record a folder outside the checkout',async t=>{
 const f=fixture(t),outside=fs.mkdtempSync(path.join(os.tmpdir(),'jade-other-checkout-'));
 t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
 fs.mkdirSync(path.join(outside,'schemas'));
 fs.writeFileSync(path.join(outside,'schemas','Other.jox'),'saved JOX');
 f.settings.set('savedSourceRoot','moved');
 f.vscode.window.showQuickPick=async rows=>rows.find(row=>row.browse);
 f.vscode.window.showOpenDialog=async()=>[f.vscode.Uri.file(outside)];
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.match(result.error,/inside the checkout/i);
 assert.deepEqual(f.settingUpdates,[]);
 assert(!f.calls.some(call=>call.command==='working.location'||call.command==='working.initialize'));
});
test('accepted direct settings stay normalized after reload with a different remembered profile',t=>{const f=fixture(t,{accepted:true});f.state.set('jadeNative.connectionProfile:'+f.folder.uri.toString(),'old-profile');f.configured.workingDatabaseDirectory='C:/Old/working';f.configured.workingSeedDirectory='C:/Old/seed';for(const setup of [f.setup,f.restart()]){const config=setup.configFor(f.folder);assert.equal(config.connection,'existing');assert.equal(config.workingMode,'existing');assert.equal(config.databasePath,'C:/Working/system');assert.equal(config.workingDatabaseDirectory,undefined);assert.equal(config.workingSeedDirectory,undefined);}const original=JSON.parse(fs.readFileSync(path.join(f.root,'jade.json')));fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({...original,connection:'new-project'}));delete f.configured.databasePath;assert.throws(()=>f.setup.configFor(f.folder),/Set Up Project.*review/);});
test('missing cloned direct profile uses reviewed native repair before Working preview',async t=>{const f=fixture(t,{missingProfile:true}),before=fs.readFileSync(path.join(f.root,'jade.json'));const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const repair=f.calls.filter(c=>c.command==='cli');assert.equal(repair.length,2);assert(repair[1].args.argv.includes('--install'));assert(!repair[1].args.argv.some(value=>/^vscode-/.test(value)));assert.deepEqual(fs.readFileSync(path.join(f.root,'jade.json')),before);assert(f.calls.some(c=>c.command==='working.location'));});

test('busy test or Scratch ownership prevents setup from releasing any client',async t=>{const f=fixture(t);let released=false;f.workspace.executing=true;f.workspace.beforeSetup=async()=>{released=true;};f.vscode.window.showWarningMessage=async(_message,_options,action)=>action;const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/operation.*running|Wait|busy/i);assert.equal(released,false);assert.equal(f.workspace.executing,true,'The existing execution owner must remain untouched');});
test('confirmed ambiguous selection completes setup before committing its profile alias',async t=>{const f=fixture(t,{ambiguous:true,complete:true}),key='jadeNative.connectionProfile:'+f.folder.uri.toString();const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,true,JSON.stringify(result));const init=f.calls.find(c=>c.command==='working.initialize');assert.equal(init.profileAtRequest,undefined);assert.equal(init.args.config.connection,'second');assert.equal(f.state.get(key),'second');assert.equal(f.setup.configFor(f.folder).connection,'second');assert.equal(f.setup.configFor(f.folder).workingMode,'existing');});

test('fresh direct Working adopts and restores native-resolved storage without a project file or profile',async t=>{
 const storagePath='C:/Private Jade/cache',f=fixture(t,{complete:true,withoutProject:true,nativeStoragePath:storagePath});
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.completed,true,JSON.stringify(result));
 assert.equal(f.calls.find(row=>row.command==='working.initialize').args.config.storagePath,storagePath);
 assert.equal(f.workspace.project(f.folder).provider.config.storagePath,storagePath);
 assert.equal(f.restart().configFor(f.folder).storagePath,storagePath);
 assert.equal(fs.existsSync(path.join(f.root,'jade.json')),false);
 assert.equal(f.state.get('jadeNative.connectionProfile:'+f.folder.uri.toString()),undefined);
 for(const clearedStorage of ['',undefined]){
  f.configured.storagePath=clearedStorage;
  for(const setup of [f.setup,f.restart()])assert.equal(setup.configFor(f.folder).storagePath,storagePath,'Cleared storage setting: '+String(clearedStorage));
 }
 f.configured.storagePath='C:/Other/cache';
 for(const setup of [f.setup,f.restart()])assert.throws(()=>setup.configFor(f.folder),/Set Up Project.*review/);
});

test('older accepted Working without saved storage still uses its explicit storage setting',t=>{
 const f=fixture(t,{accepted:true}),storagePath='C:/Private Jade/configured cache';
 f.configured.storagePath=storagePath;
 for(const setup of [f.setup,f.restart()]){
  const target=setup.configFor(f.folder);
  assert.equal(target.databasePath,'C:/Working/system');
  assert.equal(target.storagePath,storagePath);
 }
});

test('repeat direct Setup keeps only the accepted working connection and still requests consent',async t=>{
 const f=fixture(t,{complete:true,withoutProject:true});
 const preflights=[];
 f.workspace.beforeSetup=async retained=>preflights.push(retained);
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);
 assert.ok(preflights.length>0&&preflights.every(value=>value===undefined));
 const accepted=f.workspace.project(f.folder);
 preflights.length=0;
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);
 assert.equal(f.warnings.length,2,'Both native writes require consent');
 assert.equal(f.calls.filter(row=>row.command==='working.initialize').length,2);
 assert.equal(preflights.length,2);
 assert.equal(preflights[0],preflights[1],'Both preflights must check the same captured connection');
 assert.deepEqual(preflights[0],{project:accepted,owner:accepted.ownedClient,connection:accepted.provider.connection});
 accepted.provider.connection.closed=true;
 preflights.length=0;
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);
 assert.ok(preflights.length>0&&preflights.every(value=>value===undefined),'A dead owner takes the normal release path');
});

test('a replacement native Working identity at the same configured path does not keep the accepted session',async t=>{
 const f=fixture(t,{complete:true,withoutProject:true}),preflights=[];
 f.workspace.beforeSetup=async retained=>preflights.push(retained);
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);
 f.setWorkingIdentity('replacement-at-same-path');preflights.length=0;
 assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);
 assert.equal(f.calls.filter(row=>row.command==='working.initialize').at(-1).args.expectedWorkingIdentity,'replacement-at-same-path');
 assert.ok(preflights.length>0&&preflights.every(value=>value===undefined));
});

test('failed native reconciliation does not commit a pending profile choice',async t=>{const f=fixture(t,{ambiguous:true,complete:true}),request=f.client.request;f.client.request=function(command,...args){return command==='working.initialize'?{promise:Promise.resolve({passed:false,code:6026,report:{error:'Native saved source rejected'}})}:request.call(this,command,...args);};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/Native saved source rejected/);assert.equal(f.state.get('jadeNative.connectionProfile:'+f.folder.uri.toString()),undefined);assert.equal(f.workspace.executing,false);});
test('settings changed while native cleanup waits stop setup before staging',async t=>{
 const f=fixture(t,{complete:true});
 f.workspace.beforeSetup=async()=>{
  await Promise.resolve();
  f.configured.databasePath='C:/OtherWorking/system';
  f.client.fork=()=>assert.fail('Setup must not stage the previous settings');
 };
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.passed,false);
 assert.match(result.error,/settings changed during native cleanup/i);
 assert.equal(f.workspace.executing,false);
 assert(!f.calls.some(row=>row.command==='working.initialize'));
});
test('failed owned preflight releases only setup execution ownership',async t=>{const f=fixture(t,{complete:true});f.workspace.beforeSetup=async()=>{throw Error('Owned closure refused');};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/Owned closure refused/);assert.equal(f.workspace.executing,false);assert(!f.calls.some(row=>row.command==='working.initialize'));});
 test('a newly explicit profile cannot inherit accepted database paths for another alias',t=>{const f=fixture(t,{accepted:true});f.configured.connection='explicit-new';delete f.configured.installPath;delete f.configured.databasePath;delete f.configured.iniPath;assert.throws(()=>f.setup.configFor(f.folder),/Set Up Project.*review/);});

test('empty canonical schemas cannot hide saved JOX in a selected custom root',async t=>{const f=fixture(t),custom=path.join(f.root,'src','jade');fs.mkdirSync(path.join(custom,'schemas'),{recursive:true});fs.renameSync(f.file,path.join(custom,'schemas','Fish.jox'));let asked=false;f.vscode.window.showOpenDialog=async()=>{asked=true;return[{fsPath:custom}];};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(asked,true);assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[custom]);});

test('explicit repo-relative schemaPath is validated and preserved before Working review',async t=>{const f=fixture(t),schema=path.join(f.root,'src','jade','schemas');fs.mkdirSync(schema,{recursive:true});fs.writeFileSync(path.join(schema,'Fish.jox'),'saved custom JOX');const project={sourceFormat:'jox',connection:'existing',schemaPath:'src/jade/schemas'};fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify(project));const before=fs.readFileSync(path.join(f.root,'jade.json'));const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert(f.calls.some(c=>c.command==='find'&&c.pattern.base.fsPath===schema));const target=f.calls.find(c=>c.command==='working.location');assert.equal(target.args.config.schemaPath,'src/jade/schemas');assert.deepEqual(target.args.config.workspaceRoots,[f.root]);assert.deepEqual(fs.readFileSync(path.join(f.root,'jade.json')),before);});
for(const schemaPath of ['../outside','missing-custom'])test('invalid schemaPath stops before Working target review: '+schemaPath,async t=>{const f=fixture(t);const file=path.join(f.root,'jade.json'),project=JSON.parse(fs.readFileSync(file));fs.writeFileSync(file,JSON.stringify({...project,schemaPath}));const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/schemaPath|folder|inside/i);assert(!f.calls.some(c=>c.command==='working.location'));assert.equal(f.warnings.length,0);});
test('accepted custom schemaPath survives setup and reload without rewriting jade.json',async t=>{const f=fixture(t,{complete:true}),schema=path.join(f.root,'src','jade','schemas');fs.mkdirSync(schema,{recursive:true});fs.writeFileSync(path.join(schema,'Custom.jox'),'saved JOX');const file=path.join(f.root,'jade.json'),project=JSON.parse(fs.readFileSync(file));fs.writeFileSync(file,JSON.stringify({...project,schemaPath:'src/jade/schemas'}));const before=fs.readFileSync(file);const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,true,JSON.stringify(result));assert.equal(f.setup.configFor(f.folder).schemaPath,'src/jade/schemas');assert.equal(f.restart().configFor(f.folder).schemaPath,'src/jade/schemas');assert.deepEqual(fs.readFileSync(file),before);});
test('an empty explicit schemaPath stops before overwrite confirmation',async t=>{const f=fixture(t),schema=path.join(f.root,'empty-domain');fs.mkdirSync(schema);const file=path.join(f.root,'jade.json'),project=JSON.parse(fs.readFileSync(file));fs.writeFileSync(file,JSON.stringify({...project,schemaPath:'empty-domain'}));const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/saved JOX/);assert.equal(f.warnings.length,0);assert(!f.calls.some(c=>c.command==='working.location'));});
test('native schema namespace refusal is shown before any overwrite consent',async t=>{const f=fixture(t),schema=path.join(f.root,'renamed');fs.mkdirSync(schema);fs.writeFileSync(path.join(schema,'Fish.jox'),'saved JOX');const file=path.join(f.root,'jade.json');fs.writeFileSync(file,JSON.stringify({sourceFormat:'jox',connection:'existing',schemaPath:'renamed'}));const request=f.client.request;f.client.request=function(command,...args){return command==='working.location'?{promise:Promise.resolve({passed:false,code:2,report:{error:'schemaPath must end in the native schemas folder'}})}:request.call(this,command,...args);};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/schemaPath must end/);assert.equal(f.warnings.length,0);assert(!f.calls.some(row=>row.command==='working.initialize'));});
test('explicit schemaPath is checked even when the broad workspace scan is empty',async t=>{const f=fixture(t),schema=path.join(f.root,'chosen','schemas');fs.mkdirSync(schema,{recursive:true});const source=path.join(schema,'Custom.jox');fs.writeFileSync(source,'saved JOX');const file=path.join(f.root,'jade.json');fs.writeFileSync(file,JSON.stringify({sourceFormat:'jox',connection:'existing',schemaPath:'chosen/schemas'}));f.vscode.workspace.findFiles=async pattern=>pattern.base.fsPath===schema?[{fsPath:source}]:[];const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert(f.calls.some(c=>c.command==='working.location'));assert(!f.calls.some(c=>c.command==='cli'));});
test('an ancestor project relative source root is sent as the validated absolute folder',async t=>{const f=fixture(t),sourceRoot=path.join(f.root,'source-data'),opened=path.join(f.root,'editor');fs.mkdirSync(path.join(sourceRoot,'schemas'),{recursive:true});fs.mkdirSync(opened);fs.writeFileSync(path.join(sourceRoot,'schemas','Custom.jox'),'saved JOX');fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',workspaceRoots:['source-data'],schemaPath:'source-data/schemas'}));f.folder.uri={scheme:'file',fsPath:opened,toString:()=>pathToFileURL(opened).href};f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({rootUri:{fsPath:f.root}})})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const target=f.calls.find(c=>c.command==='working.location');assert.deepEqual(target.args.config.workspaceRoots,[sourceRoot]);assert.equal(target.args.cwd,opened);});
test('direct acceptance removes the legacy checkout marker before a later profile change',async t=>{const f=fixture(t,{remembered:true,complete:true});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,true,JSON.stringify(result));assert(!f.state.get('jadeNative.acceptedGitFirstCheckouts').includes(f.folder.uri.toString()));f.configured.connection='new-profile';delete f.configured.databasePath;delete f.configured.installPath;delete f.configured.iniPath;assert.throws(()=>f.restart().configFor(f.folder),/Set Up Project.*review/);});
test('legacy private runtime cannot override the selected profile during direct review',async t=>{const f=fixture(t,{remembered:true});delete f.configured.installPath;const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));const discovery=f.calls.find(c=>c.command==='prepare');assert(!discovery.args.argv.includes('C:/Old'));assert.equal(f.calls.find(c=>c.command==='working.location').args.config.installPath,'C:/Jade');});

test('custom schema folder is visible beside Working before overwrite consent',async t=>{const f=fixture(t),schema=path.join(f.root,'src','jade','schemas');fs.mkdirSync(schema,{recursive:true});fs.writeFileSync(path.join(schema,'Custom.jox'),'saved JOX');fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',schemaPath:'src/jade/schemas'}));const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true);assert(f.warnings[0].detail.includes('Schema folder: '+schema));});
test('failed direct adoption restores the prior live legacy selection as well as persisted state',async t=>{const f=fixture(t,{remembered:true,complete:true}),before=f.setup.configFor(f.folder);assert.equal(before.workingMode,'git-first');f.workspace.adoptProject=()=>{throw Error('Adoption refused');};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,false);assert.match(result.error,/Adoption refused/);assert(f.state.get('jadeNative.acceptedGitFirstCheckouts').includes(f.folder.uri.toString()));assert.equal(f.setup.configFor(f.folder).workingMode,'git-first');});

test('removing an accepted explicit profile does not retain its database over the project alias',async t=>{const f=fixture(t,{complete:true});f.configured.connection='override-profile';assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);assert.equal(f.setup.configFor(f.folder).connection,'override-profile');delete f.configured.connection;delete f.configured.installPath;delete f.configured.databasePath;delete f.configured.iniPath;for(const setup of [f.setup,f.restart()]){assert.throws(()=>setup.configFor(f.folder),/Set Up Project.*review/);}});
test('declared sibling workspaceRoots are reviewed without a JOX hit in the opened folder',async t=>{const f=fixture(t),sourceRoot=path.join(f.root,'source-data'),opened=path.join(f.root,'editor');fs.mkdirSync(path.join(sourceRoot,'schemas'),{recursive:true});fs.mkdirSync(opened);fs.writeFileSync(path.join(sourceRoot,'schemas','Custom.jox'),'saved JOX');fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',workspaceRoots:['source-data']}));f.folder.uri={scheme:'file',fsPath:opened,toString:()=>pathToFileURL(opened).href};f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({rootUri:{fsPath:f.root}})})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[sourceRoot]);assert(!f.calls.some(c=>c.command==='cli'));});

test('ancestor connection-only config detects canonical schemas outside the opened editor folder',async t=>{const f=fixture(t),opened=path.join(f.root,'editor');fs.mkdirSync(opened);f.folder.uri={scheme:'file',fsPath:opened,toString:()=>pathToFileURL(opened).href};f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({rootUri:{fsPath:f.root}})})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[f.root]);assert(!f.calls.some(c=>c.command==='cli'));});
test('unaccepted malformed project does not crash normal config and blocks setup',async t=>{const f=fixture(t),file=path.join(f.root,'jade.json');fs.writeFileSync(file,'{ invalid');delete f.configured.databasePath;assert.doesNotThrow(()=>f.setup.configFor(f.folder));assert.equal(f.setup.configFor(f.folder).databasePath,undefined);const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert(result.error.includes('jade.json'));assert(!f.calls.some(c=>['prepare','working.location','working.initialize','cli'].includes(c.command)));});

for(const value of ['null','[]','true'])test('non-object project JSON is controlled and cannot prepare Working: '+value,async t=>{const f=fixture(t);fs.writeFileSync(path.join(f.root,'jade.json'),value);delete f.configured.databasePath;assert.doesNotThrow(()=>f.setup.configFor(f.folder));assert.equal(f.setup.configFor(f.folder).databasePath,undefined);const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/jade.json.*object/i);assert(!f.calls.some(c=>['prepare','working.location','working.initialize','cli'].includes(c.command)));});

test('repo-relative schemaPath defaults to repository root with project config in editor subfolder',async t=>{const f=fixture(t),opened=path.join(f.root,'editor');fs.mkdirSync(opened);fs.unlinkSync(path.join(f.root,'jade.json'));fs.writeFileSync(path.join(opened,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',schemaPath:'schemas'}));f.folder.uri={scheme:'file',fsPath:opened,toString:()=>pathToFileURL(opened).href};f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({rootUri:{fsPath:f.root}})})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[f.root]);});

test('connection-only config below Git root still discovers canonical repository schemas',async t=>{const f=fixture(t),opened=path.join(f.root,'tools');fs.mkdirSync(opened);fs.unlinkSync(path.join(f.root,'jade.json'));fs.writeFileSync(path.join(opened,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing'}));f.folder.uri={scheme:'file',fsPath:opened,toString:()=>pathToFileURL(opened).href};f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>({rootUri:{fsPath:f.root}})})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.deepEqual(f.calls.find(c=>c.command==='working.location').args.config.workspaceRoots,[f.root]);});
for(const mode of ['git-first','source-backed'])test('explicit '+mode+' overrides accepted direct mode after reload',t=>{const f=fixture(t,{accepted:true});f.configured.workingMode=mode;delete f.configured.databasePath;for(const setup of [f.setup,f.restart()]){const config=setup.configFor(f.folder);assert.equal(config.workingMode,mode);assert.equal(config.databasePath,undefined);}});

test('deleted remembered profile is rediscovered without replacing it before successful direct acceptance',async t=>{const f=fixture(t,{remembered:true,complete:true}),key='jadeNative.connectionProfile:'+f.folder.uri.toString();f.state.set(key,'deleted-profile');const request=f.client.request;f.client.request=function(command,args,...rest){if(command==='prepare'&&args.argv.includes('deleted-profile')){f.calls.push({command,args});return{promise:Promise.resolve({passed:false,code:2,report:{error:"Unknown Jade connection profile 'deleted-profile'. Run jade-cli init."}})};}return request.call(this,command,args,...rest);};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,true,JSON.stringify(result));const discovery=f.calls.filter(c=>c.command==='prepare');assert(discovery.some(c=>!c.args.argv.includes('--profile')));assert.equal(f.calls.find(c=>c.command==='working.initialize').profileAtRequest,'deleted-profile');assert.equal(f.state.get(key),'existing');});
test('missing explicit override never repairs a different project-file alias',async t=>{const f=fixture(t,{missingProfile:true});f.configured.connection='missing-override';const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/override|configured.*profile/i);assert(!f.calls.some(c=>c.command==='cli'));assert(!f.warnings.some(w=>/missing private|missing on this machine/.test(w.message)));});

for(const unset of ['',undefined])test('cleared settings do not erase native-resolved profile paths: '+String(unset),async t=>{const f=fixture(t);f.configured.databasePath=unset;const request=f.client.request;f.client.request=function(command,args,...rest){const result=request.call(this,command,args,...rest);if(command==='prepare')return{promise:result.promise.then(value=>({...value,prepared:{...value.prepared,config:{...value.prepared.config,databasePath:'C:/Working/system'}}}))};return result;};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(f.calls.find(c=>c.command==='working.location').args.config.databasePath,'C:/Working/system');});
test('declared schema path without a Git repository stops before native preparation',async t=>{const f=fixture(t);fs.writeFileSync(path.join(f.root,'jade.json'),JSON.stringify({sourceFormat:'jox',connection:'existing',schemaPath:'schemas'}));f.vscode.extensions.getExtension=()=>({activate:async()=>({enabled:true,getAPI:()=>({git:{path:'git'},openRepository:async()=>undefined})})});const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/Git.*initial|initial.*Git/i);assert(!f.calls.some(c=>['prepare','working.location','working.initialize','cli'].includes(c.command)));});

test('editing an accepted direct project blocks ordinary operations until setup is reviewed again',async t=>{const f=fixture(t,{complete:true});assert.equal((await f.setup.onboarding.setup(f.folder.uri)).completed,true);const file=path.join(f.root,'jade.json');fs.writeFileSync(file,JSON.stringify(JSON.parse(fs.readFileSync(file)),null,2));for(const setup of [f.setup,f.restart()])assert.throws(()=>setup.configFor(f.folder),/Set Up Project.*review|review.*Set Up Project/i);const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.completed,true,JSON.stringify(result));assert.equal(f.setup.configFor(f.folder).workingMode,'existing');});

test('profile path changes during consent cannot be masked by resolved replay overrides',async t=>{const f=fixture(t,{complete:true});for(const key of ['installPath','databasePath','iniPath','server'])delete f.configured[key];let database='C:/Working/system';const request=f.client.request;f.client.request=function(command,args,...rest){const result=request.call(this,command,args,...rest);if(command==='prepare')return{promise:result.promise.then(value=>{const argv=args.argv,index=argv.indexOf('--database');return{...value,prepared:{...value.prepared,config:{...value.prepared.config,databasePath:index<0?database:argv[index+1]}}};})};return result;};const warning=f.vscode.window.showWarningMessage;f.vscode.window.showWarningMessage=async(...args)=>{const choice=await warning(...args);database='C:/ChangedProfile/system';return choice;};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false,JSON.stringify(result));assert.match(result.error,/changed after Working review/);assert(!f.calls.some(c=>c.command==='working.initialize'));});
test('changing an accepted explicit alias blocks operations until another setup review',t=>{const f=fixture(t,{accepted:true});f.configured.connection='new-profile';for(const setup of [f.setup,f.restart()])assert.throws(()=>setup.configFor(f.folder),/Set Up Project.*review/);});

test('automatic native profile discovery cannot overwrite a concurrent workspace selection',async t=>{const f=fixture(t,{remembered:true,complete:true}),key='jadeNative.connectionProfile:'+f.folder.uri.toString(),request=f.client.request;let first=true;f.client.request=function(command,args,...rest){const result=request.call(this,command,args,...rest);if(command==='prepare'&&first){first=false;return{promise:result.promise.then(value=>{f.state.set(key,'concurrent-user');return value;})};}return result;};const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false,JSON.stringify(result));assert.match(result.error,/profile changed after review/);assert.equal(f.state.get(key),'concurrent-user');assert(!f.calls.some(c=>c.command==='working.initialize'));});

for(const [key,value] of [['databasePath','C:/Other/system'],['iniPath','C:/Other/jade.ini'],['installPath','C:/OtherJade'],['server','multiUser']])test('changing accepted target setting requires fresh review: '+key,t=>{const f=fixture(t,{accepted:true});f.configured[key]=value;for(const setup of [f.setup,f.restart()])assert.throws(()=>setup.configFor(f.folder),/Set Up Project.*review/);});

test('local extended-length Working path reaches native storage classification',async t=>{const f=fixture(t);f.configured.databasePath=String.raw`\\?\C:\Working\system`;const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(f.calls.find(c=>c.command==='working.location').args.config.databasePath,f.configured.databasePath);});
test('extended UNC Working paths are refused before native preparation',async t=>{const f=fixture(t);f.configured.databasePath=String.raw`\\?\UNC\server\share\system`;const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/Network path/);assert(!f.calls.some(c=>c.command==='working.location'));});

for(const mode of ['source-backed','git-first'])test('an explicit project mode switch bypasses stale direct acceptance: '+mode,t=>{const f=fixture(t,{accepted:true}),file=path.join(f.root,'jade.json');fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),workingMode:mode}));delete f.configured.databasePath;for(const setup of [f.setup,f.restart()]){const config=setup.configFor(f.folder);assert.equal(config.workingMode,mode);assert.equal(config.databasePath,undefined);}});
test('explicit project source-backed declaration wins over a detected existing mode',t=>{const f=fixture(t,{accepted:true}),file=path.join(f.root,'jade.json');fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),workingMode:'source-backed'}));f.configured.workingMode='existing';assert.equal(f.setup.configFor(f.folder).workingMode,'source-backed');});

for(const invalid of ['{ invalid','null','unreadable'])test('accepted direct project read or parse failure blocks all target use: '+invalid,async t=>{const f=fixture(t,{accepted:true}),file=path.join(f.root,'jade.json');if(invalid==='unreadable'){fs.unlinkSync(file);fs.mkdirSync(file);}else fs.writeFileSync(file,invalid);for(const setup of [f.setup,f.restart()])assert.throws(()=>setup.configFor(f.folder),/jade.json.*Set Up Project/i);const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.passed,false);assert.match(result.error,/jade.json.*Set Up Project/i);assert(!f.calls.some(c=>['prepare','working.location','working.initialize','cli'].includes(c.command)));});

test('official CLI capability reaches direct Working review despite disabled legacy seed initialization',{skip:process.platform!=='win32'},async t=>{
 const f=fixture(t,{stock:true}),capability=await require('./released-capability.cjs').releasedCapability();
 f.client.sourceCapabilities=async()=>({sourceSemantic:{format:1,providers:[capability]}});
 const result=await f.setup.onboarding.setup(f.folder.uri);assert.equal(result.cancelled,true,JSON.stringify(result));assert.equal(f.warnings.length,1);assert(f.calls.some(row=>row.command==='working.location'));assert(!f.calls.some(row=>row.command==='working.initialize'));assert.match(f.warnings[0].detail,/Working-only changes.*overwritten/);
});

test('Set Up Project binds the reviewed stock provider without requiring bundled initialization or sync',async t=>{
 const f=fixture(t,{complete:true,stock:true});
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.passed,true,JSON.stringify(result));
 const initialization=f.calls.find(row=>row.command==='working.initialize');
 assert.equal(initialization.args.deploymentProvider,'stock');
 assert.equal(initialization.args.config.databasePath,f.configured.databasePath);
 assert.equal(initialization.args.overwriteWorkingChanges,true);
});

test('Set Up Project refuses a bundled preview from a CLI advertising stock setup',async t=>{
 const f=fixture(t,{complete:true,stock:true,deploymentProvider:'bundled'});
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.passed,false,JSON.stringify(result));
 assert.match(result.error,/did not confirm stock JadeGit/);
 assert(!f.calls.some(row=>row.command==='working.initialize'));
});

test('a stock-only package refuses a stale CLI without a stock setup capability',async t=>{
 const f=fixture(t,{complete:true,requireStock:true});
 const result=await f.setup.onboarding.setup(f.folder.uri);
 assert.equal(result.passed,false,JSON.stringify(result));
 assert.match(result.error,/did not confirm stock JadeGit/);
 assert(!f.calls.some(row=>row.command==='working.initialize'));
});
