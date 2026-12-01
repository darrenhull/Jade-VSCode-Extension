'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ClassWorkspaceCopilot}=require('../../extension/src/ClassWorkspaceCopilot');

function fixture({available=true}={}) {
  const editor={document:{uri:{scheme:'file',fsPath:'C:/project/schemas/Ledger/types/Widget.jox'}}};
  const executions=[],messages=[];
  const vscode={window:{activeTextEditor:editor,showInformationMessage:async message=>messages.push(message)},
    commands:{getCommands:async()=>available?['inlineChat.start']:[],executeCommand:async(...args)=>executions.push(args)}};
  return {editor,vscode,executions,messages,action:new ClassWorkspaceCopilot(vscode)};
}

test('opens inline chat on the exact focused local JOX editor without a prompt or automatic submission',async()=>{
  const f=fixture();
  assert.deepEqual(await f.action.edit(f.editor),{opened:true});
  assert.deepEqual(f.executions,[['inlineChat.start',{autoSend:false}]]);
});

test('shows capability guidance while retaining the editable file when inline chat is unavailable',async()=>{
  const f=fixture({available:false});
  assert.deepEqual(await f.action.edit(f.editor),{opened:false});
  assert.equal(f.vscode.window.activeTextEditor,f.editor);
  assert.deepEqual(f.executions,[]);
  assert.match(f.messages[0],/enable GitHub Copilot Chat/i);
});

test('does not launch a chat in a different editor or for a projected virtual document',async()=>{
  const f=fixture();
  f.vscode.commands.getCommands=async()=>{
    f.vscode.window.activeTextEditor={document:f.editor.document};
    return ['inlineChat.start'];
  };
  await assert.rejects(f.action.edit(f.editor),/focus changed/i);
  f.vscode.window.activeTextEditor=f.editor;
  f.editor.document.uri.scheme='jade-source';
  await assert.rejects(f.action.edit(f.editor),/open saved JOX/i);
  assert.deepEqual(f.executions,[]);
});

test('preserves exact source contents and selection across command discovery',async()=>{
  const f=fixture();
  f.editor.document.version=1;
  f.editor.selection={isEqual:other=>other?.range==='saved method',range:'saved method'};
  f.vscode.commands.getCommands=async()=>{
    f.editor.document.version=2;
    return ['inlineChat.start'];
  };
  await assert.rejects(f.action.edit(f.editor),/source or selection changed/i);
  f.vscode.commands.getCommands=async()=>{
    f.editor.selection={range:'another method'};
    return ['inlineChat.start'];
  };
  await assert.rejects(f.action.edit(f.editor),/source or selection changed/i);
  assert.deepEqual(f.executions,[]);
});
