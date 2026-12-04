'use strict';
const {EditorState,Compartment}=require('@codemirror/state');
const {EditorView,keymap,lineNumbers,highlightActiveLine,drawSelection}=require('@codemirror/view');
const {indentOnInput,bracketMatching,syntaxHighlighting,StreamLanguage}=require('@codemirror/language');
const {autocompletion,completionKeymap}=require('@codemirror/autocomplete');
const {defaultKeymap,indentWithTab}=require('@codemirror/commands');
const {tags,tagHighlighter,highlightTree}=require('@lezer/highlight');
const {setDiagnostics}=require('@codemirror/lint');
const {normalized,toSourceOffset,toEditorOffset,sourceInsertion}=require('./method-editor-projection');
const keyword=/^(?:begin|end|vars|constants|if|then|else|elseif|endif|while|do|endwhile|foreach|in|endforeach|for|to|step|endfor|reversed|repeat|until|return|continue|break|create|delete|transient|persistent|updating|unitTest|epilog|rescue|on|raise|retry|self|inheritMethod|null|true|false|beginTransaction|commitTransaction|abortTransaction|beginTransientTransaction|commitTransientTransaction|abortTransientTransaction|protected|public|private|abstract|final|typeMethod|input|output|io|condition|webService|serverExecution|clientExecution)\b/i;
const type=/^(?:String|StringUtf8|Integer|Integer64|Boolean|Object|Any|Class|Date|Time|TimeStamp|Timestamp|TimeStampInterval|TimeStampOffset|Decimal|Real|Binary|Byte|Character|MemoryAddress|Point|StringArray|IntegerArray|ObjectArray|Exception|Process|Schema)\b/;
const jade=StreamLanguage.define({startState:()=>({commentEnd:null,quote:null}),token(stream,state){
 if(state.commentEnd){if(stream.skipTo(state.commentEnd)){stream.match(state.commentEnd);state.commentEnd=null;}else stream.skipToEnd();return 'comment';}
 if(state.quote){while(!stream.eol()){const c=stream.next();if(c==='\\'){stream.next();continue;}if(c===state.quote){if(stream.peek()===c){stream.next();continue;}state.quote=null;break;}}return 'string';}
 if(stream.eatSpace())return null;if(stream.match('//')){stream.skipToEnd();return 'comment';}
 if(stream.match('/*')){state.commentEnd='*/';return 'comment';}
 if(stream.match('`')){state.commentEnd='`';return 'comment';}
 if(stream.match(/["']/)){state.quote=stream.current();return 'string';}
 if(stream.match(keyword))return 'keyword';if(stream.match(type))return 'typeName';
 if(stream.match(/^(?:#[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i))return 'number';
 if(stream.match(/^[A-Za-z_]\w*/))return 'variableName';stream.next();return null;
}});
const theme=EditorView.theme({'&':{height:'100%',fontSize:'var(--vscode-editor-font-size,13px)',backgroundColor:'var(--vscode-editor-background)',color:'var(--vscode-editor-foreground)'},'.cm-scroller':{fontFamily:'var(--vscode-editor-font-family,monospace)',overflow:'auto'},'.cm-gutters':{backgroundColor:'var(--vscode-editorGutter-background)',color:'var(--vscode-editorLineNumber-foreground)',border:'none'},'.cm-content':{caretColor:'var(--vscode-editorCursor-foreground)'},'&.cm-focused .cm-cursor':{borderLeftColor:'var(--vscode-editorCursor-foreground)'},'.cm-tooltip':{backgroundColor:'var(--vscode-editorSuggestWidget-background)',color:'var(--vscode-editorSuggestWidget-foreground)',border:'1px solid var(--vscode-editorSuggestWidget-border)'},'.cm-activeLine':{backgroundColor:'var(--vscode-editor-lineHighlightBackground)'},'&.cm-focused':{outline:'none'}});
const colors = tagHighlighter([
 { tag: tags.keyword, class: 'jade-syntax-keyword' },
 { tag: tags.string, class: 'jade-syntax-string' },
 { tag: tags.comment, class: 'jade-syntax-comment' },
 { tag: tags.number, class: 'jade-syntax-number' },
 { tag: tags.typeName, class: 'jade-syntax-type' }
]);

function highlightSource(element, source) {
 // Keep unusually large methods selectable without generating a large DOM.
 if (source.length > 262144) { element.textContent = source; return; }
 const document = element.ownerDocument, fragment = document.createDocumentFragment();
 let offset = 0;
 const plain = end => {
  if (end > offset) fragment.append(document.createTextNode(source.slice(offset, end)));
 };
 highlightTree(jade.parser.parse(source), colors, (from, to, className) => {
  plain(from);
  const token = document.createElement('span');
  token.className = className;
  token.textContent = source.slice(from, to);
  fragment.append(token);
  offset = to;
 });
 plain(source.length);
 element.replaceChildren(fragment);
}
function mount(element,{postMessage}){
 let snapshot,projected='',disposed=false,applying=false,inflight=false,conflict=false,sequence=0;
 const pending=[],waiters=[],actions=[],requests=new Map(),editable=new Compartment();
 const emit=message=>postMessage(message);
 function send(){if(inflight||!pending.length||!snapshot||conflict)return;inflight=true;emit({command:'editorEdit',edit:{version:snapshot.version,uri:snapshot.uri,owner:snapshot.owner,member:snapshot.member,kind:snapshot.kind||'method',...pending[0].edit},draft:{owner:snapshot.owner,member:snapshot.member,kind:snapshot.kind||'method',version:snapshot.version,text:projected}});}
 function command(name){return()=>{const action={command:name,...(name==='editorSave'?{uri:snapshot?.uri}:{})};if(pending.length)actions.push(action);else emit(action);return true;};}
 function sourceAction(name){return()=>{if(conflict){emit({command:'editorActionBlocked'});return true;}return command(name)();};}
 function navigate(action, offset = view.state.selection.main.head) {
  if (!snapshot?.available || snapshot.canNavigate === false) return false;
  if (pending.length || conflict) { emit({command:'editorNavigationBlocked'}); return true; }
  const { uri, version, owner, member, kind = 'method' } = snapshot;
  emit({command:'editorNavigate', action, offset:toSourceOffset(projected, offset), uri, version, owner, member, kind});
  return true;
 }
 function settled(){if(pending.length||conflict)return;for(const waiter of waiters.splice(0))waiter.resolve();for(const action of actions.splice(0))emit(action);}
 function fail(message){conflict=true;for(const waiter of waiters.splice(0))waiter.reject(new Error(message||'The method edit could not be applied. Your draft is preserved.'));actions.length=0;emit({command:'editorConflict',message});}
 function complete(context){if(!snapshot||pending.length||conflict)return null;const id=++sequence;return new Promise(resolve=>{const timer=setTimeout(()=>{requests.delete(id);resolve(null);},3000);requests.set(id,{resolve,timer,offset:context.pos});emit({command:'editorCompletions',id,version:snapshot.version,offset:toSourceOffset(projected,context.pos),trigger:context.explicit?undefined:context.state.sliceDoc(Math.max(0,context.pos-1),context.pos)});});}
 const view=new EditorView({parent:element,state:EditorState.create({doc:'',extensions:[EditorState.transactionFilter.of(transaction=>{if(transaction.docChanged&&!applying&&(!snapshot?.available||snapshot.readOnly||conflict))return [];if(transaction.docChanged&&!applying&&sourceInsertion(transaction.newDoc.toString(),projected,snapshot?.lineEnding).length>262144){emit({command:'editorNotice',message:'Method draft is too large for protected editing. Open Original Source to edit this method.'});return [];}return transaction;}),lineNumbers(),highlightActiveLine(),drawSelection(),theme,jade,syntaxHighlighting(colors),bracketMatching(),indentOnInput(),editable.of([EditorView.editable.of(false),EditorState.readOnly.of(true)]),autocompletion({override:[complete]}),keymap.of([{key:'F5',run:sourceAction('editorBuild'),stopPropagation:true,preventDefault:true},{key:'Shift-F5',run:sourceAction('editorPublish'),stopPropagation:true,preventDefault:true},{key:'Ctrl-F5',run:sourceAction('editorRunTests'),stopPropagation:true,preventDefault:true},{key:'Mod-z',run:command('editorUndo')},{key:'Mod-Shift-z',run:command('editorRedo')},{key:'Mod-y',run:command('editorRedo')},{key:'Mod-s',run:command('editorSave'),stopPropagation:true,preventDefault:true},{key:'F12',run:()=>navigate('definition'),stopPropagation:true},{key:'Shift-F12',run:()=>navigate('references'),stopPropagation:true},{key:'Mod-F12',run:()=>navigate('implementation'),stopPropagation:true},...completionKeymap,...defaultKeymap,indentWithTab]),EditorView.domEventHandlers({click(event,current){if(event.button===0&&(event.ctrlKey||event.metaKey)){const offset=current.posAtCoords({x:event.clientX,y:event.clientY});if(offset!==null&&navigate('definition',offset)){event.preventDefault();return true;}}return false;}}),EditorView.updateListener.of(update=>{if(!update.docChanged||applying)return;const before=update.startState.doc.toString(),after=update.state.doc.toString();let from=0;while(from<before.length&&from<after.length&&before[from]===after[from])from++;let end=before.length,last=after.length;while(end>from&&last>from&&before[end-1]===after[last-1]){end--;last--;}
 const start=toSourceOffset(projected,from),sourceEnd=toSourceOffset(projected,end),insert=sourceInsertion(after.slice(from,last),projected,snapshot?.lineEnding);projected=projected.slice(0,start)+insert+projected.slice(sourceEnd);emit({command:'editorDraft',draft:{owner:snapshot.owner,member:snapshot.member,kind:snapshot.kind||'method',version:snapshot.version,text:projected}});pending.push({edit:{start,end:sourceEnd,text:insert},expected:projected});send();})]})});
 function update(next){if(disposed)return;const same=snapshot&&snapshot.uri===next.uri&&snapshot.owner===next.owner&&snapshot.member===next.member&&(snapshot.kind||'method')===(next.kind||'method');if(same&&next.version<snapshot.version)return;let replace=true;
 if(same&&pending.length){replace=false;if(next.text===pending[0].expected){pending.shift();inflight=false;replace=!pending.length;}else if(next.version!==snapshot.version){replace=false;fail('Source changed while an edit was pending. Your method draft is preserved; open original source to resolve it.');}}
 if(!same){pending.length=0;inflight=false;conflict=false;}
 snapshot=next;if(replace)projected=next.text||'';applying=true;try{const text=normalized(next.text||''),changes=replace&&view.state.doc.toString()!==text?{from:0,to:view.state.doc.length,insert:text}:undefined;const selection=changes?{anchor:Math.min(view.state.selection.main.anchor,text.length),head:Math.min(view.state.selection.main.head,text.length)}:undefined;view.dispatch({...(changes?{changes,selection}:{}),effects:editable.reconfigure([EditorView.editable.of(Boolean(next.available)&&!next.readOnly&&(next.text||'').length<=262144&&!conflict),EditorState.readOnly.of(!next.available||next.readOnly||(next.text||'').length>262144||conflict)])});}finally{applying=false;}send();settled();}
 return {update,fail,acceptRecovered(next){pending.length=0;actions.length=0;inflight=false;conflict=false;snapshot=undefined;update(next);},hasPending:()=>pending.length>0,flush(){if(conflict)return Promise.reject(new Error('Resolve the preserved method draft before changing selection.'));if(!pending.length)return Promise.resolve();return new Promise((resolve,reject)=>waiters.push({resolve,reject}));},focus:()=>view.focus(),navigate,complete(id,result){const request=requests.get(id);if(!request)return;requests.delete(id);clearTimeout(request.timer);const options=(result?.items||[]).filter(item=>!item.complex).map(item=>({label:item.label,detail:item.detail,apply:(current,completion,from,to)=>current.dispatch({changes:{from:item.range?toEditorOffset(projected,item.range.start):from,to:item.range?toEditorOffset(projected,item.range.end):to,insert:item.insertText||item.label}}),type:item.kind===1?'method':'variable'}));request.resolve({from:request.offset,options});},diagnostics(items){view.dispatch(setDiagnostics(view.state,(items||[]).map(item=>({from:Math.max(0,Math.min(view.state.doc.length,toEditorOffset(projected,item.start))),to:Math.max(0,Math.min(view.state.doc.length,toEditorOffset(projected,item.end))),message:item.message,severity:['error','warning','info','hint'][item.severity]||'info',source:item.source}))));},dispose(){disposed=true;for(const waiter of waiters.splice(0))waiter.reject(new Error('Editor closed.'));for(const request of requests.values()){clearTimeout(request.timer);request.resolve(null);}requests.clear();view.destroy();}};
}
window.jadeMethodEditor={mount,highlightSource};
