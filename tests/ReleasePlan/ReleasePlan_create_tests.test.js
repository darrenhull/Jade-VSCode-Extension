'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const ReleasePlan=require('../../scripts/ReleasePlan.cjs');
test('create rejects mismatched tags and produces verified checksums',t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'jade-release-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(path.join(root,'extension'));fs.mkdirSync(path.join(root,'dist'));fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version:'0.11.0'}));fs.writeFileSync(path.join(root,'extension/package.json'),JSON.stringify({name:'jade-native-runner-cpp-preview',version:'0.11.0'}));fs.writeFileSync(path.join(root,'dist/jade-native-runner-cpp-preview-0.11.0.vsix'),'vsix');assert.throws(()=>ReleasePlan.create(root,'v0.12.0'),/version/i);const plan=ReleasePlan.create(root,'v0.11.0');assert.match(fs.readFileSync(plan.checksums,'utf8'),/^[a-f0-9]{64}  jade-native-runner-cpp-preview-0.11.0.vsix\n$/);});
test('create refuses a missing VSIX rather than publishing a partial release',t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'jade-release-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(path.join(root,'extension'));fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version:'0.11.0'}));fs.writeFileSync(path.join(root,'extension/package.json'),JSON.stringify({name:'jade-native-runner-cpp-preview',version:'0.11.0'}));assert.throws(()=>ReleasePlan.create(root,'v0.11.0'),/VSIX/i);});
test('create validates only a deliberate alpha with matching extension and tag',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'jade-release-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const version='1.2.3-alpha.2',name='jade-native-runner-cpp-preview';
 fs.mkdirSync(path.join(root,'extension'));
 fs.mkdirSync(path.join(root,'dist'));
 fs.writeFileSync(path.join(root,'extension/package.json'),JSON.stringify({name,version}));
 fs.writeFileSync(path.join(root,'dist',name+'-'+version+'.vsix'),'vsix');
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version}));
 assert.throws(()=>ReleasePlan.create(root,'v'+version),/version/i);
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version,jadeReleaseChannel:'alpha'}));
 assert.throws(()=>ReleasePlan.create(root,'v1.2.3'),/version/i);
 assert.equal(ReleasePlan.create(root,'v'+version).version,version);
});
