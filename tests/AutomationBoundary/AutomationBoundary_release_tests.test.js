'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
test('approved main builds publish through the shared immutable consumer publisher',()=>{
 const ci=fs.readFileSync(path.join(root,'.github/workflows/ci.yml'),'utf8');
 assert.ok(ci.includes("github.ref == 'refs/heads/main'"));assert.doesNotMatch(ci,/tags:|startsWith\(github.ref, 'refs\/tags\/v'\)/);
 assert.ok(ci.includes('uses: ./.github/workflows/publish-consumer.yml'));
 assert.match(ci,/needs: \[build, release-guard\]/);
 const publisher=fs.readFileSync(path.join(root,'.github/workflows/publish-consumer.yml'),'utf8');
 assert.match(publisher,/ReleasePublisher\.cjs/);
 assert.match(publisher,/fetch-depth: 0/);
 assert.match(publisher,/permissions:\s+contents: write/);
});

test('manual publishing is opt-in and both publish jobs require protected main', () => {
 const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
 assert.match(ci, /^  workflow_dispatch:\n    inputs:\n      publish:\n(?:        [^\n]+\n)*        type: boolean\n        default: false$/m);
 const gate = "github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.publish == true))";
 for (const job of ['release-guard', 'release']) {
  const condition = ci.match(new RegExp('^  ' + job + ':\\n    if: (.+)$', 'm'));
  assert.equal(condition?.[1], gate, job);
 }
});
