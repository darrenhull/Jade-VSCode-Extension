'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('../NativeSourceWorkspace/fixtures/vscode.cjs');
const {registerJoxWorkspace}=require('../../extension/src/register-jox-workspace');
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function cancellation(){
 const listeners=new Set(),token={isCancellationRequested:false,onCancellationRequested(listener){listeners.add(listener);return{dispose:()=>listeners.delete(listener)};}};
 return{token,cancel(){token.isCancellationRequested=true;for(const listener of listeners)listener();},listeners};
}
function host(reply, flags){
 let f;
 f=setup({testing:true,flags,reply:(command,request,events)=>{
  const supplied=reply?.(command,request,f,events);if(supplied!==undefined)return supplied;
  if(command==='source.semantic.query')return{passed:true,code:0,body:{...f.snapshot,items:['One','Other'].map((owner,index)=>({id:'test-'+index,parentId:f.document.entityId,name:'value',kind:'method',testIdentity:{schema:'Example',class:owner,method:'value'}})),total:2,offset:0,limit:100,nextOffset:null}};
 }});
 const problems=new Map(),collections=[];
 f.vscode.languages.createDiagnosticCollection=name=>{const collection={name,clear:()=>problems.clear(),set:(uri,items)=>problems.set(uri.toString(),items),dispose(){this.disposed=true;problems.clear();}};collections.push(collection);return collection;};
 f.vscode.Diagnostic=class{constructor(range,message,severity){Object.assign(this,{range,message,severity});}};
 f.vscode.DiagnosticSeverity={Error:0};
 const registered=registerJoxWorkspace(f.vscode,f.context,{client:f.client,configFor:()=>f.config});
 return{...f,registered,problems,collections};
}

test('command-created TestRun Stop cancels the captured native request and skips later class batches',async()=>{
 let finish;
 const h=host(command=>{
  if(command==='test')return new Promise(resolve=>finish=resolve);
  if(command==='cancel'){finish({passed:false,code:130,cancelled:true,report:{tests_completed:false,cleanup_complete:true}});return{passed:true,code:0};}
 }),stop=cancellation();
 const controller=h.registered.testing.controller,create=controller.createTestRun;
 controller.createTestRun=request=>Object.assign(create(request),{token:stop.token});
 const project=await h.registered.workspace.prepare(h.folder),uri=await h.registered.workspace.open(project,h.document.entityId);
 await h.registered.testing.discover();
 const pending=h.commands.get('jadeNative.runLocalTests')(uri);
 while(!finish)await turn();
 stop.cancel();
 // Resolve only to keep the RED control bounded if the created token is ignored.
 if(!h.requests.some(value=>value.command==='cancel'))finish({passed:false,code:130,cancelled:true,report:{tests_completed:false,cleanup_complete:true}});
 const result=await pending,request=h.requests.find(value=>value.command==='test'),cancel=h.requests.find(value=>value.command==='cancel');
 assert.ok(cancel,'Stop never cancelled the captured native request');assert.equal(cancel.body.operationId,request.id);assert.equal(cancel.client,request.client);
 assert.equal(h.requests.filter(value=>value.command==='test').length,1);assert.equal(result.code,130);
 assert.equal(h.testRuns[0].filter(value=>value.name==='skipped').length,2);assert.equal(h.testRuns[0].filter(value=>value.name==='passed').length,0);
 assert.equal(h.testRuns[0].at(-1).name,'end');assert.equal(stop.listeners.size,0);assert.equal(h.registered.workspace.executing,false);
});

test('container Run, the inline Run All action and global Run All each use one qualified native batch', async () => {
 const h = host((command, request) => {
  if (command !== 'test') return;
  const results = request.savedTestIdentities.map(identity => ({
   ...identity, status: identity.class === 'One' ? 'passed' : 'failed', message: 'Other case failed'
  }));
  return { passed: false, code: 1, report: { tests_completed: true, cleanup_complete: true, results } };
 }, { stockWorkingTests: true, stockWorkingTestBatch: true });
 await h.registered.testing.discover();
 const container = h.registered.testing.controller.items.get(h.folder.uri.toString());
 await h.registered.testing.run({ include: [container] });
 await h.commands.get('jadeNative.runAllTestsInContainer')(container);
 await h.registered.testing.run({});
 const calls = h.requests.filter(row => row.command === 'test');
 assert.equal(calls.length, 3);
 for (const call of calls) {
  assert.deepEqual(call.body.savedTestIdentities.map(identity => identity.class), ['One', 'Other']);
  assert.equal(call.body.sourceSnapshot, undefined);
 }
 for (const run of h.testRuns) {
  assert.equal(run.find(row => row.name === 'passed').args[0].label, 'value');
  assert.match(run.find(row => row.name === 'failed').args[0].id, /Other/);
  assert.equal(run.find(row => row.name === 'failed').args[1].message, 'Other case failed');
 }
});


const largeStockIdentities = count => Array.from({length: count}, (_, index) => ({
 schema: 'Example', class: 'Type' + Math.floor(index / 90), method: 'test' + index
}));
test('Profile This Test runs one qualified selection and keeps an assertion failure with its profile', async () => {
 let stale = false;
 const identities = largeStockIdentities(2);
 const h = stockTestingHost(identities, { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384,
  stockWorkingTestProfile: true }, (command, request) => {
  assert.equal(command, 'test');
  if (stale) return { passed: false, code: 2, report: { reason: 'savedCheckoutNotApplied', executionAttempted: false,
   canApplyWorkingChanges: true, workingIdentity: 'working', savedCheckoutIdentity: 'saved', blockingPaths: ['schemas/Example/types/Type0.jox'],
   blockingPathCount: 1, omittedBlockingPathCount: 0 } };
  return { passed: false, code: 1, report: { tests_completed: true, cleanup_complete: true,
   results: request.savedTestIdentities.map(identity => ({ ...identity, status: 'failed', message: 'Assertion failed' })),
   ...(request.profileSelectedTest ? { testProfile: { status: 'complete', version: 1, durationUnit: 'milliseconds',
    processId: 42, methodCount: 1, truncated: false, rows: [{ ...request.savedTestIdentities[0], calls: 3,
     selfElapsedMilliseconds: 2, totalElapsedMilliseconds: 4 }] } } : {}) } };
 });
 const notices = [], panels = [];
 h.vscode.window.showWarningMessage = async message => { notices.push(message); };
 h.vscode.window.createWebviewPanel = () => {
  const panel = { webview: { cspSource: 'test:', onDidReceiveMessage: () => ({ dispose() {} }) }, onDidDispose: () => ({ dispose() {} }), reveal() {} };
  panels.push(panel); return panel;
 };
 await h.registered.testing.discover();
 const root = h.registered.testing.controller.items.get(h.folder.uri.toString());
 const items = []; root.children.forEach(item => items.push(item));
 const profile = h.commands.get('jadeNative.profileSelectedTest');
 assert.equal(typeof profile, 'function');
 await profile(root);
 await profile(...items);
 assert.equal(notices.length, 2);
 assert.equal(h.requests.filter(row => row.command === 'test').length, 0);
 const start = h.requests.length;
 await profile(items[0]);
 const rows = h.requests.slice(start);
 assert.equal(rows.filter(row => row.command === 'test').length, 1);
 assert.equal(rows.find(row => row.command === 'test').body.profileSelectedTest, true);
 assert.deepEqual(rows.find(row => row.command === 'test').body.savedTestIdentities, [identities[0]]);
 assert.ok(!rows.some(row => row.command === 'source.semantic.prepare'));
 assert.equal(h.testRuns.at(-1).filter(row => row.name === 'failed').length, 1);
 assert.match(panels[0].webview.html, /Assertion failed/u);
 assert.match(panels[0].webview.html, /Self elapsed/u);
 await h.registered.testing.run({ include: [items[0]] });
 assert.equal(h.requests.filter(row => row.command === 'test').at(-1).body.profileSelectedTest, undefined);
 stale = true;
 const previousRequests = h.requests.length;
 await profile(items[0]);
 assert.equal(h.requests.slice(previousRequests).filter(row => row.command === 'test').length, 1);
 assert.equal(notices.length, 2);
 assert.equal(panels.length, 1);
 assert.match(panels[0].webview.html, /Apply Working Changes/u);
 assert.doesNotMatch(panels[0].webview.html, /Self elapsed/u);
});

test('older stock CLI cannot fall back to an ordinary test when profiling is requested', async () => {
 const h = stockTestingHost(largeStockIdentities(1), {}, () => assert.fail('An unsupported profile must not launch a test.'));
 const panel = { webview: { onDidReceiveMessage: () => ({ dispose() {} }) }, onDidDispose: () => ({ dispose() {} }) };
 h.vscode.window.createWebviewPanel = () => panel;
 await h.registered.testing.discover();
 let item;
 h.registered.testing.controller.items.get(h.folder.uri.toString()).children.forEach(value => { item = value; });
 const start = h.requests.length;
 await h.commands.get('jadeNative.profileSelectedTest')(item);
 assert.match(panel.webview.html, /Profiling unavailable/u);
 assert.ok(!h.requests.slice(start).some(row => row.command === 'test' || row.command === 'source.semantic.prepare'));
});
function stockTestingHost(identities, flags, execute) {
 return host((command, request, fixture, events) => {
  if (command === 'test' || command === 'cancel') return execute(command, request, fixture, events);
  if (command === 'source.semantic.query') {
   const { offset, limit } = request, end = offset + limit;
   return { passed: true, code: 0, body: { ...fixture.snapshot, offset, limit, total: identities.length,
    nextOffset: end < identities.length ? end : null,
    items: identities.slice(offset, end).map(testIdentity => ({ id: testIdentity.method, name: testIdentity.method,
     kind: 'method', testIdentity })) } };
  }
 }, { stockWorkingTests: true, stockWorkingTestBatch: true, ...flags });
}

test('Testing reviews the saved paths and retries only its original selection after approval', async () => {
 const identities = largeStockIdentities(2);
 const stale = { passed: false, code: 2, report: { reason: 'savedCheckoutNotApplied', executionAttempted: false,
  canApplyWorkingChanges: true, workingIdentity: 'working-id', savedCheckoutIdentity: 'saved-id',
  blockingPaths: ['schemas/Example/types/Type0.jox'], blockingPathCount: 1, omittedBlockingPathCount: 0 } };
 const h = stockTestingHost(identities, { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 }, (command, request) => {
  assert.equal(command, 'test');
  if (!request.applySavedWorkingChanges) return stale;
  assert.equal(request.expectedWorkingIdentity, 'working-id');
  assert.equal(request.expectedSavedCheckoutIdentity, 'saved-id');
  return { passed: true, code: 0, report: { tests_completed: true, cleanup_complete: true,
   results: request.savedTestIdentities.map(identity => ({ ...identity, status: 'passed' })) } };
 });
 const prompts = [];
 h.vscode.window.showWarningMessage = async (...args) => { prompts.push(args); return args.at(-1); };
 await h.registered.testing.discover();
 const start = h.requests.length;
 const result = await h.registered.testing.run({});
 const requests = h.requests.slice(start).filter(request => request.command === 'test');
 assert.equal(result.passed, true);
 assert.equal(prompts.length, 1);
 assert.equal(prompts[0].at(-1), 'Apply Working Changes & Run');
 assert.match(prompts[0][1].detail, /schemas\/Example\/types\/Type0\.jox/);
 assert.equal(requests.length, 2);
 assert.deepEqual(requests[1].body.savedTestIdentities, requests[0].body.savedTestIdentities);
 assert.equal(requests[0].client, requests[1].client);
 assert.ok(!h.requests.slice(start).some(request => ['working.initialize', 'source.semantic.prepare'].includes(request.command)));
 assert.equal(h.testRuns[0].filter(row => row.name === 'passed').length, identities.length);
});

test('standalone Apply Working Changes reviews once and uses the same delta command without tests or Scratch', async () => {
 const h=host((command, request)=>{
  if(command!=='working.applySavedChanges')return;
  if(!request.applySavedWorkingChanges)return {passed:false,code:2,report:{reason:'savedCheckoutNotApplied',executionAttempted:false,
   canApplyWorkingChanges:true,workingIdentity:'working-id',savedCheckoutIdentity:'saved-id',
   blockingPaths:['schemas/Example/types/Type0.jox'],blockingPathCount:1,omittedBlockingPathCount:0}};
  return {passed:true,code:0,report:{appliedWorkingChanges:true,workingCommit:'prepared-commit',executionAttempted:false}};
 }, {stockWorkingApplySavedChanges:true});
 const messages=[];
 h.vscode.window.showWarningMessage=async (_title,_options,action)=>{assert.equal(action,'Apply Working Changes');return undefined;};
 h.vscode.window.showInformationMessage=async message=>{messages.push(message);};
 assert.equal((await h.commands.get('jadeNative.applyWorkingChanges')()).passed,false);
 assert.deepEqual(h.requests.map(request=>request.command),['working.applySavedChanges']);
 assert.equal(h.requests[0].body.applySavedWorkingChanges,undefined);
 h.requests.length=0;
 h.vscode.window.showWarningMessage=async (_title,_options,action)=>action;
 const result=await h.commands.get('jadeNative.applyWorkingChanges')();
 assert.equal(result.report.appliedWorkingChanges,true);
 assert.deepEqual(messages,['Applied saved Jade changes to Working.']);
 assert.deepEqual(h.requests.map(request=>request.command),['working.applySavedChanges','working.applySavedChanges']);
 const [preview, apply]=h.requests;
 assert.equal(preview.client,apply.client);
 assert.deepEqual(apply.body,{...preview.body,applySavedWorkingChanges:true,expectedWorkingIdentity:'working-id',expectedSavedCheckoutIdentity:'saved-id'});
 assert.equal(h.registered.workspace.executing,false);
});

test('Testing never retries a failed apply and exposes native compiler text without fabricated Problems', async () => {
 const compiler = 'Compile error 6027 in Example::Type0::test0, method line 3';
 const h = stockTestingHost(largeStockIdentities(2), { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 }, (command, request) => {
  assert.equal(command, 'test');
  if (request.applySavedWorkingChanges) return { passed:false, code:6027, report:{ executionAttempted:false,
   error:'Working apply failed', compilerErrors:[compiler] } };
  return { passed:false,code:2,report:{reason:'savedCheckoutNotApplied',executionAttempted:false,
   canApplyWorkingChanges:true,workingIdentity:'working-id',savedCheckoutIdentity:'saved-id',
   blockingPaths:['schemas/Example/types/Type0.jox'],blockingPathCount:1,omittedBlockingPathCount:0}};
 });
 h.vscode.window.showWarningMessage=async (_title,_options,action)=>action;
 await h.registered.testing.discover();
 const result=await h.registered.testing.run({});
 assert.equal(result.report.executionAttempted,false);
 assert.equal(h.requests.filter(row=>row.command==='test').length,2);
 assert.equal(h.testRuns[0].filter(row=>row.name==='passed').length,0);
 assert.ok(h.testRuns[0].some(row=>row.name==='appendOutput'&&row.args[0].includes(compiler)));
 assert.equal(h.problems.size,0);
});

for (const version of [undefined, 2]) test('10,211 stock tests retain every outcome with batch capability ' + version, async () => {
 const identities = largeStockIdentities(10211);
 const failed = new Set(['test0', 'test4096', 'test10210']);
 const skipped = new Set(['test4095', 'test8192']);
 const flags = version === 2 ? { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 } : {};
 const h = stockTestingHost(identities, flags, (command, request) => {
  assert.equal(command, 'test');
  const rows = request.savedTestIdentities.map(identity => ({ ...identity,
   status: failed.has(identity.method) ? 'failed' : skipped.has(identity.method) ? 'skipped' : 'passed' }));
  const passed = !rows.some(row => row.status === 'failed');
  return { passed, code: passed ? 0 : 1, report: { tests_completed: true, cleanup_complete: true, results: rows } };
 });
 await h.registered.testing.discover();
 const result = await h.registered.testing.run({});
 const calls = h.requests.filter(row => row.command === 'test');
 assert.deepEqual(calls.map(call => call.body.savedTestIdentities.length), version === 2 ? [10211] : [4096, 4096, 2019]);
 for (const { body } of calls) assert.equal(body.stockWorkingTestBatchVersion, version);
 assert.deepEqual(calls.flatMap(call => call.body.savedTestIdentities), identities);
 assert.equal(result.report.tests_selected, identities.length);
 assert.equal(result.report.results.length, identities.length);
 const statuses = h.testRuns[0].filter(row => ['passed', 'failed', 'skipped', 'errored'].includes(row.name));
 assert.equal(statuses.length, identities.length);
 assert.equal(new Set(statuses.map(row => row.args[0].id)).size, identities.length);
 assert.deepEqual(statuses.filter(row => row.name === 'failed').map(row => row.args[0].label), [...failed]);
 assert.deepEqual(statuses.filter(row => row.name === 'skipped').map(row => row.args[0].label), [...skipped]);
 assert.equal(statuses.filter(row => row.name === 'passed').length, 10206);
 assert.equal(result.code, 1);
});

test('confirmed schema outcomes update a 10,211-test run before the terminal reply', async () => {
 const identities = largeStockIdentities(10211);
 let emit, finish;
 const h = stockTestingHost(identities, { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 },
  (command, request, _fixture, events) => {
   assert.equal(command, 'test');
   emit = results => events?.({ event: 'test.schemaCompleted', schema: 'Example', results });
   return new Promise(resolve => { finish = () => resolve({ passed: false, code: 1, report: {
    tests_completed: true, cleanup_complete: true, results: request.savedTestIdentities.map((identity, index) => ({
     ...identity, status: index === 1 ? 'failed' : 'passed', ...(index === 1 ? { message: 'Native assertion' } : {}) }))
   } }); });
  });
 await h.registered.testing.discover();
 const pending = h.registered.testing.run({});
 while (!finish) await turn();
 const first = { ...identities[0], status: 'passed' }, second = { ...identities[1], status: 'failed', message: 'Native assertion' };
 emit([first, { ...identities[2], status: 'running' }, { ...identities[2], schema: 'Foreign', status: 'passed' }]);
 emit([first, second]);
 const outcomes = () => h.testRuns[0].filter(row => ['passed', 'failed', 'skipped', 'errored'].includes(row.name));
 const live = outcomes();
 const endedEarly = h.testRuns[0].some(row => row.name === 'end');
 finish();
 const result = await pending;
 assert.equal(endedEarly, false);
 assert.deepEqual(live.map(row => [row.name, row.args[0].label]), [['passed', 'test0'], ['failed', 'test1']]);
 assert.equal(live[1].args[1].message, 'Native assertion');
 assert.equal(outcomes().length, identities.length);
 assert.equal(new Set(outcomes().map(row => row.args[0].id)).size, identities.length);
 assert.equal(result.report.results.length, identities.length);
 assert.equal(h.requests.filter(row => row.command === 'test').length, 1);
});

test('oversized version 2 selection reports the advertised limit without starting a test', async () => {
 const h = stockTestingHost(largeStockIdentities(3),
  { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 2 },
  () => ({ passed: true, code: 0, report: { tests_completed: true, cleanup_complete: true, results: [] } }));
 await h.registered.testing.discover();
 const result = await h.registered.testing.run({});
 assert.equal(h.requests.filter(row => row.command === 'test').length, 0);
 assert.match(result.report.error, /selected 3.*supports up to 2/i);
 assert.equal(h.testRuns[0].filter(row => row.name === 'errored').length, 3);
});

for (const closed of [false, true]) test('earlier schema outcomes survive ' + (closed ? 'a lost CLI connection' : 'an incomplete terminal report'), async () => {
 const identities = largeStockIdentities(2);
 const h = stockTestingHost(identities, { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 },
  (_command, request, _fixture, events) => {
   events({ event: 'test.schemaCompleted', schema: 'Example', results: [{ ...request.savedTestIdentities[0], status: 'passed' }] });
   if (closed) return Promise.reject(Error('CLI closed before completing its request'));
   return { passed: true, code: 0, report: { tests_completed: true, cleanup_complete: true, results: [] } };
  });
 await h.registered.testing.discover();
 const result = await h.registered.testing.run({});
 assert.equal(result.passed, false);
 assert.match(result.report.error, closed ? /CLI closed/ : /every selected test/);
 assert.deepEqual(result.report.results, [{ ...identities[0], status: 'passed' }]);
 assert.deepEqual(h.testRuns[0].filter(row => ['passed', 'errored'].includes(row.name))
  .map(row => [row.name, row.args[0].label]), [['passed', 'test0'], ['errored', 'test1']]);
});

for (const completed of [0, 1]) test('Stop cancels the sole version 2 request with ' + completed + ' confirmed outcomes', async () => {
 const stop = cancellation(), identities = largeStockIdentities(10211);
 let finish;
 const h = stockTestingHost(identities,
  { stockWorkingTestBatchVersion: 2, stockWorkingTestBatchMaxTests: 16384 },
  (command, request, _fixture, events) => {
   if (command === 'test') {
    if (completed) events?.({ event: 'test.schemaCompleted', schema: 'Example',
     results: [{ ...request.savedTestIdentities[0], status: 'passed' }] });
    return new Promise(resolve => { finish = () => resolve({ passed: false, code: 130,
     cancelled: true, report: { tests_completed: false, cleanup_complete: true, results: [] } }); });
   }
   finish();
   return { passed: true, code: 0, cancelled: true };
  });
 await h.registered.testing.discover();
 const pending = h.registered.testing.run({}, stop.token);
 while (!finish) await turn();
 stop.cancel();
 const result = await pending;
 const calls = h.requests.filter(row => row.command === 'test');
 assert.deepEqual(calls.map(call => call.body.savedTestIdentities.length), [10211]);
 const cancel = h.requests.find(row => row.command === 'cancel');
 assert.equal(cancel.body.operationId, calls[0].id);
 assert.equal(cancel.client, calls[0].client);
 assert.equal(result.code, 130);
 assert.equal(result.report.results.length, completed);
 assert.equal(h.testRuns[0].filter(row => row.name === 'passed').length, completed);
 assert.equal(h.testRuns[0].filter(row => row.name === 'skipped').length, identities.length - completed);
 assert.equal(h.testRuns[0].filter(row => row.name === 'errored').length, 0);
 assert.equal(stop.listeners.size, 0);
});

test('a cancelled stock batch keeps completed classes and skips the remaining descendants', async () => {
 const h = host((command, request) => {
  if (command !== 'test') return;
  return { passed: false, code: 130, cancelled: true, report: {
   tests_completed: false, cleanup_complete: true,
   results: [{ ...request.savedTestIdentities[0], status: 'passed' }]
  } };
 }, { stockWorkingTests: true, stockWorkingTestBatch: true });
 await h.registered.testing.discover();
 const container = h.registered.testing.controller.items.get(h.folder.uri.toString());
 await h.registered.testing.run({ include: [container] });
 assert.deepEqual(h.testRuns[0].filter(row => ['passed', 'skipped'].includes(row.name))
  .map(row => [row.name, JSON.parse(row.args[0].id)[2]]), [['passed', 'One'], ['skipped', 'Other']]);
});

test('native preparation cancellation skips every selected test without dispatching a class',async()=>{
 let cancelled=false;
 const native={passed:false,code:130,cancelled:true,report:{error:'Native preparation cancelled'}};
 const h=host(command=>cancelled&&command==='source.semantic.prepare'?native:undefined);
 await h.registered.testing.discover();const before=h.requests.length;cancelled=true;
 const result=await h.registered.testing.run({});
 assert.equal(result,native);assert.equal(h.requests.slice(before).some(row=>row.command==='test'),false);
 assert.equal(h.testRuns[0].filter(row=>row.name==='skipped').length,2);assert.equal(h.testRuns[0].filter(row=>row.name==='errored'||row.name==='failed'||row.name==='passed').length,0);
 assert.equal(h.testRuns[0].at(-1).name,'end');assert.equal(h.registered.workspace.executing,false);
});

test('cancellation while preparation waits in the native source queue skips tests and sends no native work',async()=>{
 const h=host(),stop=cancellation();await h.registered.testing.discover();const project=h.registered.workspace.project(h.folder);
 let release,queued=false;const gate=new Promise(resolve=>release=resolve);
 const blocked=project.provider.serializeSource(()=>gate),prepare=project.provider.prepare.bind(project.provider);
 project.provider.prepare=token=>{queued=true;return prepare(token);};
 const before=h.requests.length,pending=h.registered.testing.run({},stop.token);
 while(!queued)await turn();stop.cancel();release();await blocked;
 const result=await pending;
 assert.equal(result.code,130);assert.equal(result.cancelled,true);assert.equal(h.requests.length,before,'Cancelled queued preparation must not dispatch prepare/test/cancel');
 assert.equal(h.testRuns[0].filter(row=>row.name==='skipped').length,2);assert.equal(h.testRuns[0].filter(row=>row.name==='errored'||row.name==='passed').length,0);
 assert.equal(h.testRuns[0].filter(row=>row.name==='end').length,1);assert.equal(h.registered.workspace.executing,false);
});

test('stopping a cold test run cancels its in-flight discovery page and preserves the test tree', async () => {
 const stop = cancellation();
 let completeFirstPage;
 const h = host((command, request, f) => {
  if (command === 'cancel') return { passed: true, code: 0, cancelled: true };
  if (command !== 'source.semantic.query') return;
  const offset = request.offset;
  const page = { passed: true, code: 0, body: { ...f.snapshot, items: [{ id: 'late-test-' + offset,
   name: 'late', kind: 'method', testIdentity: { schema: 'Example', class: 'LateTest', method: 'late' + offset } }],
   total: 2, offset, limit: 100, nextOffset: offset === 0 ? 1 : null } };
  if (offset) return page;
  return new Promise(resolve => { completeFirstPage = () => resolve(page); });
 });
 const testing = h.registered.testing, controller = testing.controller;
 h.vscode.window.withProgress = async (_options, task) => task({}, stop.token);
 await controller.refreshHandler();
 const root = controller.items.get(h.folder.uri.toString());
 assert.match(root.description, /Run to discover/);
 const pending = testing.run({ include: [root] }, stop.token);
 for (let i = 0; i < 40 && !completeFirstPage; i++) await turn();
 assert.equal(typeof completeFirstPage, 'function');
 stop.cancel();
 completeFirstPage();
 await pending;
 const queries = h.requests.filter(row => row.command === 'source.semantic.query');
 const cancel = h.requests.find(row => row.command === 'cancel');
 assert.deepEqual(queries.map(row => row.body.offset), [0], 'Stop must prevent fetching the next page');
 assert.equal(cancel?.body.operationId, queries[0].id);
 assert.equal(cancel?.client, queries[0].client);
 assert.equal(controller.items.get(root.id), root);
 assert.equal(root.children.size, 0);
 assert.ok(!h.requests.some(row => row.command === 'test'));
 assert.deepEqual(h.testRuns[0].map(event => event.name), ['skipped', 'end']);
 assert.equal(stop.listeners.size, 0);
});

test('a genuine native preparation error retains original code and test errors',async()=>{
 let failing=false;const native={passed:false,code:6295,report:{error:'Original native preparation failure'}},stop=cancellation();
 const h=host(command=>{if(failing&&command==='source.semantic.prepare'){stop.cancel();return native;}});
 await h.registered.testing.discover();failing=true;const result=await h.registered.testing.run({},stop.token);
 assert.equal(stop.token.isCancellationRequested,true,'Exercise cancellation racing a genuine native failure');
 assert.equal(result,native);assert.equal(h.testRuns[0].filter(row=>row.name==='errored').length,2);
 assert.equal(h.testRuns[0].filter(row=>row.name==='skipped'||row.name==='passed').length,0);assert.equal(h.requests.some(row=>row.command==='test'),false);assert.equal(h.testRuns[0].at(-1).name,'end');
});

for(const source of ['C:/project/Example/Type.jox','Example/Type.jox'])test('completed assertion failure retains exact native source location: '+source,async()=>{
 const h=host(command=>command==='test'?{passed:false,code:1,report:{tests_completed:true,cleanup_complete:true,results:[{method:'value',status:'failed',message:'Original assertion',source,line:17,column:4}]}}:undefined);
 h.vscode.Location=class{constructor(uri,range){Object.assign(this,{uri,range});}};
 await h.registered.testing.discover();const result=await h.registered.testing.run({}),messages=h.testRuns[0].filter(row=>row.name==='failed').map(row=>row.args[1]);
 assert.equal(result.code,1);assert.equal(messages.length,2);
 for(const message of messages){assert.equal(message.message,'Original assertion');assert.equal(message.location?.uri.toString(),h.vscode.Uri.file('C:/project/Example/Type.jox').toString());assert.deepEqual(message.location.range.args,[16,3,16,3]);}
 assert.equal(h.testRuns[0].filter(row=>row.name==='passed'||row.name==='errored').length,0);assert.equal(h.testRuns[0].at(-1).name,'end');
});

test('unmapped assertion failures do not invent projection positions',async()=>{
 const h=host(command=>command==='test'?{passed:false,code:1,report:{tests_completed:true,cleanup_complete:true,results:[{method:'value',status:'failed',message:'No original mapping',source:'C:/untrusted/stale.jox',line:1,diagnostic_context_unavailable:true}]}}:undefined);
 h.vscode.Location=class{constructor(uri,range){Object.assign(this,{uri,range});}};
 await h.registered.testing.discover();await h.registered.testing.run({});
 const messages=h.testRuns[0].filter(row=>row.name==='failed').map(row=>row.args[1]);assert.equal(messages.length,2);assert.ok(messages.every(message=>message.location===undefined));
});

test('active JOX tests publish exact mapped compiler Problems and clear them only on confirmed compilation',async()=>{
 const mapped='C:/project/Example/Type.jox',generated='C:/private/package/Example.scm';
 let result={passed:false,code:8510,report:{compiled:false,tests_completed:false,cleanup_complete:true,error:'Original native compile failure',diagnostics:[
  {schema:'Example',owner:'Type',method:'value',source:mapped,line:17,column:4,error_length:3,compiler_error:6027,message:'Unknown identifier'},
  {source:generated,line:77,column:3,compiler_error:6281,message:'Generated source failure',generated_source:true,diagnostic_context_unavailable:true},
  {source:mapped,line:1,compiler_error:6281,message:'No context',diagnostic_context_unavailable:true},null
 ]}};
 const h=host(command=>command==='test'?result:undefined);
 await h.registered.testing.discover();const received=await h.registered.testing.run({});
 const problems=h.problems.get(h.vscode.Uri.file(mapped).toString());
 assert.equal(problems?.length,1,'Native mapped compilation diagnostics did not reach the active Problems collection');
 assert.deepEqual(problems[0].range.args,[16,3,16,6]);assert.equal(problems[0].code,6027);assert.match(problems[0].message,/Example.*Type.*value.*Unknown identifier/);
 assert.deepEqual(h.problems.get(h.vscode.Uri.file(generated).toString())[0].range.args,[76,2,76,3]);
 assert.equal(received.code,8510);assert.equal(received.report.error,'Original native compile failure');assert.equal(h.testRuns[0].filter(value=>value.name==='passed').length,0);
 assert.match(h.testRuns[0].filter(value=>value.name==='appendOutput').map(value=>value.args[0]).join(''),/Jade 6281.*No context/);
 for(const code of [130,124,2]){result={passed:false,code,cancelled:code===130,report:{compiled:false,diagnostics:[]}};await h.registered.testing.run({});assert.equal(h.problems.size,2,'Cancelled/startup/timeout no-compile run cleared actual compiler errors');}
 result={passed:false,code:1,report:{compiled:true,tests_completed:true,cleanup_complete:true,results:[{method:'value',status:'failed',message:'Native assertion'}]}};
 await h.registered.testing.run({});assert.equal(h.problems.size,0,'Successful compilation must retire its prior compiler Problems even when the assertion fails');
 assert.equal(h.collections.length,1);assert.ok(h.context.subscriptions.includes(h.collections[0]));h.collections[0].dispose();assert.equal(h.collections[0].disposed,true);
});

test('compiler Problems retain independent project ownership and ignore late results after disposal',()=>{
 const {NativeSourceDiagnostics}=require('../../extension/src/NativeSourceDiagnostics');
 const h=host(),store=new NativeSourceDiagnostics(h.vscode,h.collections[0]),first={},other={};
 const failed=(source,code)=>({report:{compiled:false,diagnostics:[{source,line:2,column:2,compiler_error:code,message:'Native error'}]}});
 store.report(first,failed('C:/project/first.jox',6027));store.report(other,failed('C:/other/second.jox',6026));
 store.report(first,{report:{compiled:true,diagnostics:[]}});
 assert.equal(h.problems.size,1);assert.equal([...h.problems.values()][0][0].code,6026);
 store.report(first,{report:{compiled:false,diagnostics:[{compiler_error:6281,diagnostic_context_unavailable:true,message:'No position'}]}});
 assert.equal(h.problems.size,1,'Unknown native context must not invent a selected-file Problem');
 store.report(first,{report:{compiled:true,diagnostics:{invalid:true}}});assert.equal(h.problems.size,1,'Malformed optional diagnostics must not mask the native result');
 store.dispose();h.collections[0].dispose();store.report(first,failed('C:/late.jox',6027));assert.equal(h.problems.size,0);
});


test('closing one workspace folder prunes its tests and Run All retains only live native project identities',async()=>{
 const {NativeSourceWorkspace}=require('../../extension/src/NativeSourceWorkspace');
 const {registerNativeSourceTesting}=require('../../extension/src/native-source-testing');
 let f;
 f=setup({testing:true,reply:(command,request)=>{
  if(command==='source.semantic.prepare'){
   const root=f.vscode.Uri.file(request.cwd).toString();
   return{passed:true,code:0,body:{...structuredClone(f.snapshot),projectId:request.cwd,projectRoot:root,sourceRoots:[root]}};
  }
  if(command==='source.semantic.query')return{passed:true,code:0,body:{provider:'jox',projectId:request.projectId,generation:request.generation,
   items:[{id:request.projectId+'-test',name:'value',kind:'method',testIdentity:{schema:'Example',class:'Tests',method:'value'}}],total:1,offset:0,limit:100,nextOffset:null}};
  if(command==='test')return{passed:true,code:0,report:{compiled:false,tests_completed:true,cleanup_complete:true,results:[{method:'value',status:'passed'}]}};
 }});
 const second={name:'Second',uri:f.vscode.Uri.file('C:/second')};f.vscode.workspace.workspaceFolders.push(second);
 const workspace=new NativeSourceWorkspace({vscode:f.vscode,client:f.client,configFor:folder=>({...f.config,workspaceRoots:[folder.uri.fsPath]})});workspace.register(f.context);
 const listenersBefore=f.changed.listeners.size;
 const testing=registerNativeSourceTesting(f.vscode,f.context,workspace),controller=testing.controller;
 try{
  await controller.resolveHandler();await controller.refreshHandler();
  assert.equal(controller.items.size,2);
  assert.equal(f.requests.some(row=>row.command==='source.semantic.prepare'||row.command==='source.semantic.query'),false);
  const coldRoot=controller.items.get(f.folder.uri.toString());
  assert.match(coldRoot.description,/Run to discover/);
  const coldRun=await testing.run({include:[coldRoot]});
  assert.equal(coldRun.passed,true);
  assert.deepEqual(f.requests.filter(row=>row.command==='source.semantic.prepare').map(row=>row.body.cwd.replaceAll('\\','/')),[f.folder.uri.fsPath, f.folder.uri.fsPath]);
  await testing.discover();assert.equal(controller.items.size,2);
  const removedRoot=controller.items.get(f.folder.uri.toString()),retainedRoot=controller.items.get(second.uri.toString()),removedProject=workspace.project(f.folder);
  const removedId=removedProject.provider.binding().projectId,retainedId=workspace.project(second).provider.binding().projectId;
  const retainedItems=[];retainedRoot.children.forEach(item=>retainedItems.push(item.id));
  const before=f.requests.length;f.vscode.workspace.workspaceFolders=[second];f.changed.fire({removed:[f.folder],added:[]});
  assert.equal(controller.items.get(f.folder.uri.toString()),undefined,'Closed workspace folder retained a TestController root');
  assert.equal(controller.items.get(second.uri.toString()),retainedRoot);await turn();
  assert.equal(f.requests.filter(row=>row.command==='source.semantic.closeProject'&&row.body.projectId===removedId).length,1);
  const result=await testing.run({});assert.equal(result.passed,true);
  const requests=f.requests.slice(before);
  assert.equal(requests.some(row=>row.command==='source.semantic.query'&&row.body.projectId===removedId),false);
  assert.equal(requests.some(row=>['test','source.semantic.prepare'].includes(row.command)&&row.body.cwd===removedId),false);
  assert.deepEqual(requests.filter(row=>row.command==='test').map(row=>row.body.semanticSelection.entityIds),[[retainedId+'-test']]);
  assert.equal(f.testRuns.at(-1).some(event=>event.name==='errored'),false);
  // Captured selections can outlive the visible tree: they must not revive a
  // removed project or send native work when Run is invoked again.
  const calls=f.requests.length;await testing.run({include:[removedRoot]});await testing.refreshProject(removedProject);assert.equal(f.requests.length,calls);
  assert.equal(controller.items.get(f.folder.uri.toString()),undefined,'Queued refresh revived a closed project');
  const added={name:'Added',uri:f.vscode.Uri.file('C:/added')};f.vscode.workspace.workspaceFolders.push(added);f.changed.fire({removed:[],added:[added]});
  const addedProject=workspace.project(added);await testing.discover({project:addedProject});
  assert.equal(controller.items.size,2);assert.ok(controller.items.get(added.uri.toString()));assert.equal(controller.items.get(second.uri.toString()),retainedRoot);
  const now=[];retainedRoot.children.forEach(item=>now.push(item.id));assert.deepEqual(now,retainedItems);
  assert.equal(f.changed.listeners.size,listenersBefore+1,'Testing membership handler was not lifecycle-owned');
 }finally{for(const subscription of [...f.context.subscriptions].reverse())subscription.dispose?.();}
 assert.equal(f.changed.listeners.size,0,'Disposed testing retained workspace membership listeners');
});


test('Refresh Tests lists saved tests before native preparation, then a run resolves only its exact class', async t => {
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'jade-test-discovery-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const schema='BankingTestSchema', type='AccountTest', method='canOverdraw';
 const types=path.join(root,'schemas',schema,'types');
 await fs.mkdir(types,{recursive:true});
 await fs.writeFile(path.join(root,'schemas',schema+'.jox'),'<Schema name="'+schema+'"/>');
 await fs.writeFile(path.join(types,type+'.jox'),'<Class name="'+type+'"><superclass name="SharedAccountTest"/><JadeMethod name="'+method+'"><unitTestFlags>Test</unitTestFlags></JadeMethod></Class>');
 const h=host((command,request,f)=>{
  if(command==='source.semantic.prepare'){
   const projectRoot=f.vscode.Uri.file(root).toString();
   return{passed:true,code:0,body:{...f.snapshot,projectRoot,sourceRoots:[projectRoot],timings:{decodeMilliseconds:62000},counts:{decodedFiles:40000}}};
  }
  if(command==='source.semantic.query'){
   assert.deepEqual(request.qualifiedName,{schema,type});
   return{passed:true,code:0,body:{...f.snapshot,items:[{id:'native-account-test',testIdentity:{schema,class:type,method},qualifiedName:{schema,type,member:method}}],total:1,offset:0,limit:100,nextOffset:null}};
  }
  if(command==='test')return{passed:true,code:0,report:{tests_completed:true,cleanup_complete:true,results:[{method,status:'passed'}]}};
 });
 h.folder.uri=h.vscode.Uri.file(root);
 h.config.workspaceRoots=[root];
 const controller=h.registered.testing.controller;
 await controller.resolveHandler();
 await h.commands.get('jadeNative.refreshTests')();
 assert.deepEqual(h.requests,[]);
 const items=[];
 controller.items.get(h.folder.uri.toString()).children.forEach(item=>items.push(item));
 assert.deepEqual(items.map(item=>item.label),[schema+'::'+type+'::'+method]);
 const result=await h.registered.testing.run({include:items});
 assert.equal(result.passed,true);
 assert.deepEqual(h.requests.filter(call=>call.command==='test').map(call=>call.body.semanticSelection.entityIds),[['native-account-test']]);
 const progress=h.testRuns.at(-1).filter(event=>event.name==='appendOutput').map(event=>event.args[0]).join('');
 assert.match(progress,/Checking saved source[\s\S]*JOX decode 62000 ms, 40000 files decoded[\s\S]*Starting native Working checks/);
});
