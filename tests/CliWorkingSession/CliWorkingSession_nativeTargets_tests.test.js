'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {CliWorkingSession}=require('../../extension/src/cli-client');
function fixture(handler){const requests=[];const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();child.stdin.write=text=>{const request=JSON.parse(text);requests.push(request);queueMicrotask(()=>child.stdout.emit('data',Buffer.from(JSON.stringify({id:request.id,event:'result',result:handler(request)})+'\n')));};child.kill=()=>{};return {session:new CliWorkingSession({entry:'native-cli.exe',spawn:()=>child}),requests};}
test('debug and inspection use the native working identity rather than recomputing a JavaScript path',async()=>{
 const working={root:'C:/private/native-identity',databasePath:'C:/private/native-identity/system',iniPath:'C:/private/native-identity/working.ini'};
 const f=fixture(request=>({code:0,passed:true,...(request.command==='inspect.target'?{config:{...working,readOnly:true,selection:request.target}}:{working})}));
 try{assert.deepEqual(await f.session.workingLocation({schema:'Pets'}),working);assert.deepEqual(await f.session.prepareWorking({schema:'Pets'}),working);assert.equal((await f.session.inspectionTarget({schema:'Pets'},'working')).databasePath,working.databasePath);assert.deepEqual(f.requests.map(value=>value.command),['working.location','working.prepare','inspect.target']);assert.equal(f.requests[2].target,'working');}finally{f.session.dispose();}
});
test('native target resolution failures cannot fall back to a guessed working database',async()=>{
 const f=fixture(()=>({code:2,passed:false,report:{error:'Working database belongs to another source'}}));
 try{await assert.rejects(f.session.inspectionTarget({},'working'),/another source/);await assert.rejects(f.session.prepareWorking({}),/another source/);}finally{f.session.dispose();}
});
test('explicit JOX Existing Working resolves only native target metadata without Source-backed preparation',async()=>{
 const working={workingMode:'existing',identity:'reviewed',databasePath:'C:/jox/system',iniPath:'C:/jox/jade.ini'};
 const f=fixture(request=>request.command==='working.location'
  ?{code:0,passed:true,working}
  :{code:2,passed:false,report:{error:"key 'sourceDatabasePath' not found"}});
 const config={sourceFormat:'jox',workingMode:'existing',cwd:'C:/project',configFile:'C:/project/jade.json',user:'reader',password:'secret'};
 try{
  assert.deepEqual(await f.session.inspectionTarget(config,'working'),{...working,readOnly:true});
  const [request]=f.requests;
  assert.equal(request.command,'working.location');
  assert.equal(request.checkoutOnly,true);
  assert.equal(request.cwd,config.cwd);
  assert.equal(request.configFile,config.configFile);
  assert.equal(Object.hasOwn(request.config,'user'),false);
  assert.equal(Object.hasOwn(request.config,'password'),false);
  await assert.rejects(()=>f.session.inspectionTarget(config,'source'),/sourceDatabasePath/);
  assert.deepEqual(f.requests.map(row=>row.command),['working.location','inspect.target']);
 }finally{f.session.dispose();}
});

test('explicit JOX Existing Working refuses a location that resolves another mode',async()=>{
 const f=fixture(()=>({code:0,passed:true,working:{workingMode:'source-backed',identity:'unexpected',databasePath:'C:/other/system'}}));
 try{
  await assert.rejects(()=>f.session.inspectionTarget({sourceFormat:'jox',workingMode:'existing'},'working'),/Existing Working target/);
  assert.deepEqual(f.requests.map(row=>row.command),['working.location']);
 }finally{f.session.dispose();}
});
