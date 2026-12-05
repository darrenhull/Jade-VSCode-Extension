(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else { root.jadeClassWorkspace = api; api.mount(root.document, root.acquireVsCodeApi(), root); }
})(typeof window === "undefined" ? globalThis : window, function () {
  "use strict";
  const ORDER = ["Properties", "References", "Methods", "Type methods", "Constants", "Collection keys", "Inheritance"];
  function visibleGroups(groups) {
    let remaining = 100;
    return [...groups].sort((a,b) => ORDER.indexOf(a.label) - ORDER.indexOf(b.label)).map(group => { const items = (group.items || []).slice(0,remaining); remaining -= items.length; return {...group,items}; }).filter(group => group.items.length);
  }
  function ownsSearchShortcut(target) { return !target?.isContentEditable && !["INPUT","TEXTAREA","SELECT"].includes(target?.tagName) && !target?.closest?.(".cm-editor,[contenteditable='true']"); }
  function ownsInlineCopilotShortcut(event, editorElement) {
    if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.repeat || event.isComposing || event.key?.toLowerCase() !== "i") return false;
    const content = event.target?.closest?.('.cm-content[contenteditable="true"]');
    return !!content && editorElement.contains(content);
  }
  function copilotLineDiff(before, after) {
    const oldLines = before.replace(/\r\n?/g, "\n").split("\n");
    const newLines = after.replace(/\r\n?/g, "\n").split("\n");
    let start = 0, oldEnd = oldLines.length, newEnd = newLines.length;
    while (start < Math.min(oldEnd, newEnd) && oldLines[start] === newLines[start]) start++;
    while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const old = oldLines.slice(start, oldEnd), next = newLines.slice(start, newEnd);
    const blocks = [], expanded = old.length * next.length > 250000 || old.length + next.length > 3000;
    if (expanded) {
      if (old.length) blocks.push({ kind: "removed", line: start + 1, lines: old });
      if (next.length) blocks.push({ kind: "added", line: start + 1, lines: next });
      return { expanded, blocks };
    }
    const width = next.length + 1;
    const lcs = new Uint16Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i--) {
      for (let j = next.length - 1; j >= 0; j--) {
        const index = i * width + j;
        lcs[index] = old[i] === next[j] ? 1 + lcs[index + width + 1] : Math.max(lcs[index + 1], lcs[index + width]);
      }
    }
    let i = 0, j = 0;
    function add(kind, offset, lineText) {
      const block = blocks.at(-1), line = start + offset + 1;
      if (block?.kind === kind && block.line + block.lines.length === line) block.lines.push(lineText);
      else blocks.push({ kind, line, lines: [lineText] });
    }
    while (i < old.length || j < next.length) {
      if (i < old.length && j < next.length && old[i] === next[j]) { i++; j++; }
      else if (i < old.length && (j === next.length || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
        add("removed", i, old[i]);
        i++;
      } else {
        add("added", j, next[j]);
        j++;
      }
    }
    return { expanded, blocks };
  }
  function displayValue(value) { return value === undefined || value === null || value === "" ? "Not available" : Array.isArray(value) ? value.join(", ") : String(value); }
  function sourcePath(value) { const text=String(value || "");if(!text.startsWith("file:"))return text;try{return decodeURIComponent(new URL(text).pathname).replace(/^\/(?=[A-Za-z]:)/,"");}catch{return text;} }
  function sourceLabel(identity = {}) {if(identity.sourceLabel)return identity.sourceLabel;const file=sourcePath(identity.file).replace(/\\/g,"/"),project=sourcePath(identity.projectRoot || identity.projectId).replace(/\\/g,"/").replace(/\/+$/,"");if(project&&file.toLowerCase().startsWith(project.toLowerCase()+"/"))return file.slice(project.length+1);return file.split(/[\\/]/).at(-1) || "Source unavailable";}
  function nextIndex(index, change, count) { return count ? (index + change + count) % count : -1; }
  function mount(document, vscode, window) {
    const byId=id=>document.getElementById(id), send=value=>{if(value.command==="editorConflict")showUnappliedDraft();if(value.command==="editorDraft"){pendingDraft=true;saveMode="";updateSaveView();}return vscode.postMessage(value);};
    let snapshot,revision=0,searchTimer,layoutTimer,editor,selectedId="",pickerOpen=false,focusIndex=0,restoredScroll=false,pendingQuery,unappliedDraft=false,pendingDraft=false,saveMode="",saveErrorMessage;
    const initial=vscode.getState() || {};
    let recoveryDraft,activeMemberKind="method";
    const recovery=document.createElement("section");recovery.id="draft-recovery";recovery.className="recovery-card";recovery.hidden=true;recovery.setAttribute("aria-labelledby","recovery-title");
    const recoveryTitle=document.createElement("h3");recoveryTitle.id="recovery-title";recoveryTitle.textContent="A member draft is available to recover";
    const recoveryContext=document.createElement("p");recoveryContext.id="recovery-context";
    const recoveryExplanation=document.createElement("p");recoveryExplanation.textContent="These edits were checkpointed before a source update could finish. Review them against the original source. Saving and undo still belong to the original document.";
    const recoveryPreview=document.createElement("details"),recoverySummary=document.createElement("summary"),recoveryCode=document.createElement("pre");recoverySummary.textContent="Review recovered draft";recoveryPreview.append(recoverySummary,recoveryCode);
    const recoveryActions=document.createElement("div");recoveryActions.className="recovery-actions";
    const copyDraft=document.createElement("button");copyDraft.textContent="Copy draft";copyDraft.addEventListener("click",()=>send({command:"copyDraft"}));
    const restoreDraft=document.createElement("button");restoreDraft.id="restore-draft";restoreDraft.textContent="Restore into source…";restoreDraft.addEventListener("click",()=>send({command:"restoreDraft"}));
    const discardDraft=document.createElement("button");discardDraft.textContent="Discard recovery…";discardDraft.addEventListener("click",()=>send({command:"discardDraft"}));
    recoveryActions.append(copyDraft,restoreDraft,discardDraft);recovery.append(recoveryTitle,recoveryContext,recoveryExplanation,recoveryPreview,recoveryActions);byId("canvas").prepend(recovery);
    function updateRecovery(draft){recoveryDraft=draft;recovery.hidden=!draft;if(!draft)return;const identity=draft.identity || draft;recoveryContext.textContent=[identity.schema,identity.owner,identity.member].filter(Boolean).join("::")+(draft.modifiedAt?" · "+new Date(draft.modifiedAt).toLocaleString():"");recoveryCode.textContent=draft.text || "";const member=(snapshot?.selected?.id===selectedId?snapshot.selected:undefined) || visibleGroups(snapshot?.groups || []).flatMap(group=>group.items).find(item=>item.id===selectedId);restoreDraft.disabled=!member||!["method","typeMethod","property","reference"].includes(member.kind)||member.name!==identity.member||(member.owner || snapshot?.identity?.name)!==identity.owner||member.system;restoreDraft.title=restoreDraft.disabled?"Select this member in its declaring source document before restoring.":"Review the draft and confirm before replacing the selected method.";}
    function text(id,value) { byId(id).textContent=value; }
    function node(tag,value,className) { const item=document.createElement(tag); if(value!==undefined)item.textContent=value; if(className)item.className=className; return item; }
    function remember() { const rail=byId("member-tree"); vscode.setState({ ...snapshot?.state, scrollTop:rail.scrollTop }); }
    function layout() { clearTimeout(layoutTimer); layoutTimer=setTimeout(()=>{ const railWidth=Number(byId("workspace").style.getPropertyValue("--rail-width").replace("px","")) || snapshot?.state?.railWidth || 280;send({command:"layout",railWidth,scrollTop:byId("member-tree").scrollTop});remember();},150); }
    function notice(message) {text("notice",message);byId("notice").hidden=!message;}
    function updateSaveView(){const dirty=!!snapshot?.document?.dirty,pending=pendingDraft||editor?.hasPending?.(),waiting=saveMode==="saving"||saveMode==="flushing",file=snapshot?sourceLabel({...snapshot.identity,file:snapshot.document?.uri || snapshot.identity?.file}):"current file",button=byId("save-document");button.disabled=waiting||unappliedDraft||!snapshot||!dirty&&!pending;button.textContent=waiting?"Saving…":"Save file";button.title="Save the entire "+file+" (Ctrl+S)";const state=waiting?saveMode==="flushing"?"Finishing pending edits…":"Saving…":saveMode==="error"?"Save failed; edits retained":pending?"Pending edits":dirty?"Unsaved changes":saveMode==="saved"?"Saved":"All changes saved";text("save-feedback","Entire file · "+file+" · "+state);}
    function showUnappliedDraft(){unappliedDraft=true;const label=activeMemberKind==="property"?"property":activeMemberKind==="reference"?"reference":"method";text("editor-status","Unapplied "+label+" draft · This draft has not replaced the backing source document. Review the recovery actions before changing the source.");updateSaveView();}
    function showSourceStatus(native){if(unappliedDraft){showUnappliedDraft();return;}if(native?.reason){text("editor-status",native.reason);return;}const file=native?.uri || snapshot?.document?.uri || snapshot?.identity?.file;text("editor-status",(native?.readOnly?"Source preview · ":"Editing the backing source document · ")+sourceLabel({...snapshot?.identity,file}));byId("editor-status").title=sourcePath(file);}
    byId("copilot-edit").title="Ctrl+I in the method editor";
    const copilotPanel=node("section",undefined,"recovery-card");
    copilotPanel.classList.add("inline-copilot");copilotPanel.hidden=true;copilotPanel.setAttribute("aria-label","Inline Copilot");
    const copilotPrompt=node("textarea");copilotPrompt.id="copilot-prompt";copilotPrompt.maxLength=4000;
    copilotPrompt.setAttribute("aria-label","Describe the change to this member");copilotPrompt.placeholder="Describe the change to this member";
    const copilotStatus=node("p");copilotStatus.setAttribute("role","status");
    const copilotPreview=node("div",undefined,"copilot-review");copilotPreview.hidden=true;copilotPreview.tabIndex=0;copilotPreview.setAttribute("role","region");copilotPreview.setAttribute("aria-label","Proposed method changes");
    const copilotSubmit=node("button","Send to Copilot"),copilotApply=node("button","Apply suggestion","primary"),copilotCancel=node("button","Close");
    const copilotActions=node("div",undefined,"recovery-actions");
    copilotActions.append(copilotSubmit,copilotApply,copilotCancel);
    copilotPanel.append(copilotPrompt,copilotStatus,copilotPreview,copilotActions);byId("editor-region").insertBefore(copilotPanel,byId("method-editor"));
    let copilotSequence=0, copilotRequestId, copilotApplying=false, copilotFlushing=false;
    let copilotEligible=false, copilotSource, pendingMemberSwitches=0;
    function resetCopilot() {
      copilotPanel.hidden=true;
      copilotRequestId=undefined;
      copilotApplying=false;
      copilotFlushing=false;
      copilotPrompt.value="";
      copilotStatus.textContent="";
      copilotPreview.replaceChildren();
      copilotPreview.hidden=true;
      copilotApply.hidden=true;
      copilotApply.disabled=false;
      copilotCancel.disabled=false;
      copilotCancel.textContent="Close";
      copilotSubmit.disabled=false;
    }
    function closeCopilot() {
      const wasOpen=!copilotPanel.hidden;
      resetCopilot();
      if (wasOpen) send({command:"copilotCancel"});
    }
    function openCopilot() {
      if (!copilotEligible || pendingMemberSwitches) return;
      if (unappliedDraft) {
        notice("Resolve the unapplied member draft before editing with Copilot.");
        return;
      }
      copilotPanel.hidden=false;
      copilotPrompt.focus();
    }
    function showCopilotResult(value) {
      if (copilotPanel.hidden || value.requestId !== copilotRequestId) return;
      copilotApplying=false;
      copilotSubmit.disabled=false;
      copilotApply.disabled=false;
      copilotCancel.disabled=false;
      const diff = value.error ? undefined : copilotLineDiff(value.before, value.text);
      const hasChanges = !!diff?.blocks.length;
      copilotStatus.textContent=value.error || (diff.expanded ? "Review the full affected block." :
        hasChanges ? "Review the changed lines before applying." : "Copilot proposed no changes.");
      copilotPreview.replaceChildren();
      for (const block of diff?.blocks || []) {
        const range = block.lines.length === 1 ? "line "+block.line : "lines "+block.line+"–"+(block.line + block.lines.length - 1);
        const label = (block.kind === "added" ? "Added · " : "Removed · ") + range;
        const section=node("div",undefined,"copilot-review-"+block.kind);
        section.append(node("div",label,"copilot-review-range"),node("pre",block.lines.join("\n")));
        copilotPreview.append(section);
      }
      copilotPreview.hidden=!hasChanges;
      copilotApply.hidden=!hasChanges;
      copilotCancel.textContent=hasChanges ? "Discard" : "Close";
    }
    resetCopilot();
    copilotSubmit.addEventListener("click",async()=>{
      const prompt=copilotPrompt.value.trim();
      if(!prompt||copilotSubmit.disabled||unappliedDraft)return;
      const requestId=++copilotSequence;
      copilotRequestId=requestId;
      copilotFlushing=true;
      copilotSubmit.disabled=true;
      copilotApply.hidden=true;
      copilotPreview.hidden=true;
      copilotStatus.textContent="Waiting for Copilot…";
      try {
        await editor?.flush?.();
        if(copilotRequestId===requestId) send({command:"copilotPrompt",prompt,requestId});
      } catch(error) {
        if(copilotRequestId===requestId) showCopilotResult({requestId,error:error.message});
      } finally {
        if (copilotRequestId===requestId) copilotFlushing=false;
      }
    });
    copilotApply.addEventListener("click",()=>{
      if (!copilotRequestId || copilotApply.hidden || copilotApplying) return;
      if (unappliedDraft || editor?.hasPending?.()) {
        closeCopilot();
        notice("The source changed. Submit a new Copilot request.");
        return;
      }
      copilotApplying=true;
      copilotApply.disabled=true;
      copilotSubmit.disabled=true;
      copilotCancel.disabled=true;
      send({command:"copilotApply",requestId:copilotRequestId});
    });
    copilotCancel.addEventListener("click",()=>{closeCopilot();editor?.focus?.();});
    document.addEventListener("keydown",event=>{
      if (!copilotEligible || !ownsInlineCopilotShortcut(event,byId("method-editor"))) return;
      event.preventDefault();
      event.stopPropagation();
      openCopilot();
    },true);
    function editorSnapshot(value) {
      const native=value?.editorMode==="native";
      const readOnly=native || value?.available!==true || value?.readOnly===true;
      const identity=JSON.stringify([value?.uri,value?.owner,value?.member,value?.kind]);
      copilotEligible=!readOnly && value?.canEditWithCopilot===true;
      byId("native-editor-guide").hidden=!native || value?.readOnly===true || value?.available!==true;
      byId("method-navigation").hidden=readOnly || value?.canNavigate !== true;
      byId("copilot-edit").hidden=!copilotEligible;
      if (!copilotEligible || copilotSource?.identity!==identity ||
          (!copilotApplying && !copilotFlushing && copilotSource?.version!==value?.version)) closeCopilot();
      copilotSource={identity,version:value?.version};
      byId("method-editor").hidden=readOnly;
      byId("embedded-save-hint").hidden=readOnly;
      const preview = byId("method-source-preview"), source = value?.text || "";
      preview.hidden = !readOnly || !source;
      const highlight = window.jadeMethodEditor?.highlightSource;
      if (!preview.hidden && !value?.declarationOnly && highlight) highlight(preview, source);
      else preview.textContent = preview.hidden ? "" : source;
      return native?{...value,readOnly:true}:value;
    }
    function closePicker() { pickerOpen=false;byId("member-rail").classList.remove("picker-open");byId("member-picker").setAttribute("aria-expanded","false"); }
    async function select(id) {
      const switching=id!==selectedId;
      if (switching) pendingMemberSwitches++;
      try {
        // A queued Copilot submit can be waiting on the same editor flush.
        if (switching) closeCopilot();
        await editor?.flush?.();
        if (id!==selectedId) closeCopilot();
        send({command:"select",id});
        closePicker();
      } catch(error) {
        notice(error.message || "Finish or resolve the current edit before changing members.");
      } finally {
        if (switching) pendingMemberSwitches--;
      }
    }
    function renderOverview() {
      const content=byId("overview-content");content.replaceChildren();
      const lead=node("p",snapshot.overview?.description || "Explore this class, inspect its members, or open its original source. Local saving, building and publishing are separate actions.","overview-lead");content.append(lead);
      const tiles=node("div",undefined,"overview-tiles");
      for(const group of snapshot.overview?.counts || visibleGroups(snapshot.groups || [])) { const count=group.count ?? group.total ?? group.items?.length; if(!count)continue;const tile=node("button",undefined,"overview-tile");tile.append(node("strong",String(count)),node("span",group.label));tile.addEventListener("click",()=>{byId("kind").value=({Properties:"property",References:"reference",Methods:"method","Type methods":"typeMethod",Constants:"constant","Collection keys":"key",Inheritance:"base"})[group.label];filters();byId("search").focus();});tiles.append(tile); }
      content.append(tiles);
      if(snapshot.identity?.superclass){const ancestry=node("div",undefined,"superclass-navigation"),open=node("button","Open superclass ↗");open.disabled=!snapshot.overview?.superclassIdentity;open.addEventListener("click",()=>send({command:"superclass"}));ancestry.append(open);if(!snapshot.overview?.superclassIdentity)ancestry.append(node("p",snapshot.overview?.superclassReason || "Superclass source is not available in this workspace.","hint"));content.append(ancestry);}
      if(snapshot.overview?.ancestry?.length) {
        const ancestry = node("ol");
        ancestry.setAttribute("aria-label", "Class hierarchy");
        for (const entry of snapshot.overview.ancestry)
          ancestry.append(node("li",entry.schema+"::"+entry.name+" · "+(entry.workingOnly?"Working database":"Saved JOX")));
        content.append(ancestry);
      }
      const metadata=node("dl",undefined,"metadata-grid");
      const identity=snapshot.identity || {};
      const entries=[["Schema",identity.schema],["Class",identity.name || identity.owner],["Superclass",identity.superclass],["Source",sourceLabel(identity)],["Lifetime",identity.lifetime],["Membership",identity.membership]];
      for(const [label,value] of entries) {metadata.append(node("dt",label),node("dd",displayValue(value)));} content.append(metadata);
    }
    function renderDetail(focus) {
      const member=visibleGroups(snapshot.groups || []).flatMap(group=>group.items).find(item=>item.id===selectedId) || (snapshot.selected?.id===selectedId?snapshot.selected:null);
      activeMemberKind=member?.kind || "method";
      const isEditorMember=member && (member.editableSource || ["method","typeMethod","property","reference"].includes(member.kind));
      byId("overview-content").hidden=!!member;byId("member-detail").hidden=!member||isEditorMember;byId("editor-region").hidden=!isEditorMember;
      text("detail-kind",member?member.kind.replace(/([a-z])([A-Z])/g,"$1 $2").toUpperCase():"OVERVIEW");
      text("detail-title",member?.name || "Class overview");
      text("detail-origin",member?.inherited?"Inherited from "+displayValue(member.declaringClass || member.owner):member?"Declared in "+displayValue(member.owner || snapshot.identity?.qualifiedName):"");
      byId("original").disabled=member?.workingOnly===true;
      if (!member?.editableSource) byId("copilot-edit").hidden=true;
      if(!member)renderOverview();else if(!isEditorMember)text("member-detail",member.detail || member.description || "Source details are not available for this member.");
      if(isEditorMember) {showSourceStatus({uri:member.file || snapshot.identity?.file}); if(!editor) {text("editor-status","The source editor is not available. Open Original Source to edit the backing document.");} }
      if(recoveryDraft)updateRecovery(recoveryDraft);
      if(focus){byId("detail-title").focus({preventScroll:true});text("announcement",member?member.name+", "+member.kind+", selected":"Class overview selected");}
    }
    function renderTree() {
      const tree=byId("member-tree"),oldScroll=tree.scrollTop;tree.replaceChildren();
      for(const group of visibleGroups(snapshot.groups || [])) {
        const section=node("div");section.setAttribute("role","group");const heading=node("h3",group.label+" · "+(group.total ?? group.items.length));heading.id="group-"+group.label.replace(/\W/g,"");section.setAttribute("aria-labelledby",heading.id);section.append(heading);
        for(const member of group.items){const button=node("button",undefined,"member-row");button.type="button";button.dataset.memberId=member.id;button.setAttribute("role","treeitem");button.setAttribute("aria-selected",String(member.id===selectedId));button.tabIndex=-1;const symbol=node("span",({method:"ƒ",typeMethod:"ƒ",property:"◈",reference:"↗",constant:"C",key:"⌘",base:"↑"})[member.kind] || "·","member-symbol");symbol.setAttribute("aria-hidden","true");button.append(symbol,node("span",member.name,"member-name"));if(member.inherited){const origin=node("span",member.declaringClass || member.owner || "Inherited","member-origin");button.append(origin);}button.title=[member.name,member.detail,member.inherited?"Inherited from "+(member.declaringClass || member.owner):""].filter(Boolean).join(" · ");button.addEventListener("click",()=>select(member.id));section.append(button);}tree.append(section);
      }
      const buttons=[...tree.querySelectorAll("[role=treeitem]")];const selectedIndex=buttons.findIndex(button=>button.dataset.memberId===selectedId);focusIndex=selectedIndex>=0?selectedIndex:Math.min(focusIndex,buttons.length-1);if(buttons[focusIndex])buttons[focusIndex].tabIndex=0;
      tree.tabIndex=buttons.length?-1:0;
      tree.scrollTop=!restoredScroll?(snapshot.state?.scrollTop || initial.scrollTop || 0):oldScroll;restoredScroll=true;
      const total=snapshot.total || 0,offset=snapshot.offset ?? snapshot.state?.offset ?? 0,count=buttons.length;
      text("page-status",count?`${offset+1}–${offset+count} of ${total}`:`0 of ${total}`);text("member-count",String(total));
      byId("previous").disabled=offset===0;byId("next").disabled=!(snapshot.hasMore ?? offset+count<total);
      byId("empty-state").hidden=count!==0 || !snapshot.emptyTitle && !snapshot.state?.query && snapshot.state?.kind==="all";
      text("empty-title",snapshot.emptyTitle || "No members match");
      text("empty-detail",snapshot.emptyTitle ? snapshot.emptyDetail || "" : "Try another name or clear the filters.");
      byId("clear-search").hidden=snapshot.emptyClearFilters===false;
    }
    function render(value,focus) {
      if(selectedId!==(value.state?.selectedId || "")){saveMode="";copilotEligible=false;closeCopilot();byId("copilot-edit").hidden=true;byId("method-editor").hidden=true;byId("method-source-preview").hidden=true;}
      snapshot=value;selectedId=value.state?.selectedId || "";
      byId("workspace").dataset.viewId=value.viewId || "";
      const identity=value.identity||{};text("class-name",identity.qualifiedName || [identity.schema,identity.name || identity.owner].filter(Boolean).join("::") || "Class workspace");
      text("class-context",[identity.projectName || identity.project,sourceLabel({...identity,file:value.document?.uri || identity.file})].filter(Boolean).join(" · "));byId("class-context").title=sourcePath(value.document?.uri || identity.file);
      text("source-status",value.document?.dirty?"● Unsaved source":"Workspace source");byId("source-status").classList.toggle("dirty",!!value.document?.dirty);
      if(pendingQuery===value.state?.query)pendingQuery=undefined;
      if(document.activeElement!==byId("search")&&pendingQuery===undefined)byId("search").value=value.state?.query || "";
      byId("kind").value=value.state?.kind || "all";byId("inherited").checked=!!value.state?.includeInherited;byId("inherited").disabled=!value.inheritedAvailable;byId("inherited").title=value.inheritedAvailable?"Include members with a resolved declaring class":"Inherited ownership is not resolved";text("inherited-reason",value.inheritedAvailable?"":value.inheritedReason || "Inherited members unavailable until ownership is resolved.");
      byId("workspace").style.setProperty("--rail-width",(value.state?.railWidth || 280)+"px");byId("rail-resizer").setAttribute("aria-valuenow",String(value.state?.railWidth || 280));
      byId("workspace").setAttribute("aria-busy","false");byId("failure").hidden=true;renderTree();renderDetail(focus);remember();updateSaveView();
    }
    function filters(){send({command:"filter",kind:byId("kind").value,includeInherited:byId("inherited").checked});}
    byId("search").maxLength=256;
    byId("search").addEventListener("input",()=>{const query=byId("search").value.slice(0,256);pendingQuery=query;clearTimeout(searchTimer);searchTimer=setTimeout(()=>send({command:"search",query}),120);});
    byId("kind").addEventListener("change",filters);byId("inherited").addEventListener("change",filters);
    const navigation=byId("method-navigation");
    navigation.addEventListener("click",event=>{
      const action=event.target.closest("button[data-navigation]")?.dataset.navigation;
      if(!action)return;
      navigation.open=false;
      editor?.focus?.();
      editor?.navigate?.(action);
    });
    byId("overview").addEventListener("click",()=>select(""));byId("back").addEventListener("click",()=>send({command:"backToClasses"}));byId("original").addEventListener("click",()=>send({command:"openOriginal"}));byId("native-editor-focus").addEventListener("click",()=>send({command:"openOriginal"}));byId("copilot-edit").addEventListener("click",openCopilot);byId("instances").addEventListener("click",()=>send({command:"instances"}));
    byId("save-document").addEventListener("click",async()=>{if(saveMode==="saving"||saveMode==="flushing")return;saveMode="flushing";updateSaveView();const uri=snapshot?.document?.uri;try{await editor?.flush?.();send({command:"editorSave",uri});}catch(error){saveMode="error";notice(error.message || "The current file was not saved. Your edits remain available.");updateSaveView();}});
    byId("previous").addEventListener("click",()=>send({command:"page",offset:Math.max(0,(snapshot?.state?.offset || 0)-100)}));byId("next").addEventListener("click",()=>send({command:"page",offset:(snapshot?.state?.offset || 0)+100}));
    byId("retry").addEventListener("click",()=>send({command:"retry"}));byId("clear-search").addEventListener("click",()=>{byId("search").value="";byId("kind").value="all";send({command:"search",query:""});filters();});
    byId("member-picker").addEventListener("click",()=>{pickerOpen=!pickerOpen;byId("member-rail").classList.toggle("picker-open",pickerOpen);byId("member-picker").setAttribute("aria-expanded",String(pickerOpen));if(pickerOpen)byId("search").focus();});
    byId("more").addEventListener("click",()=>{const open=byId("more").getAttribute("aria-expanded")!=="true";byId("more").setAttribute("aria-expanded",String(open));byId("original").classList.toggle("compact-visible",open);byId("instances").classList.toggle("compact-visible",open);});
    byId("member-tree").addEventListener("scroll",layout);
    byId("member-tree").addEventListener("keydown",event=>{const buttons=[...byId("member-tree").querySelectorAll("[role=treeitem]")];if(!buttons.length)return;if(["ArrowDown","ArrowUp","Home","End"].includes(event.key)){event.preventDefault();focusIndex=event.key==="Home"?0:event.key==="End"?buttons.length-1:nextIndex(buttons.indexOf(document.activeElement),event.key==="ArrowDown"?1:-1,buttons.length);for(const button of buttons)button.tabIndex=-1;buttons[focusIndex].tabIndex=0;buttons[focusIndex].focus();}else if(event.key==="Enter"&&document.activeElement.dataset.memberId){event.preventDefault();select(document.activeElement.dataset.memberId);}});
    document.addEventListener("keydown",event=>{if(event.key==="/"&&ownsSearchShortcut(event.target)){event.preventDefault();if(window.innerWidth<760){pickerOpen=true;byId("member-rail").classList.add("picker-open");byId("member-picker").setAttribute("aria-expanded","true");}byId("search").focus();}if(event.key==="Escape"&&event.target===byId("search")){event.preventDefault();if(byId("search").value){clearTimeout(searchTimer);byId("search").value="";send({command:"search",query:""});}else if(pickerOpen){closePicker();byId("member-picker").focus();}}});
    const resizer=byId("rail-resizer");resizer.addEventListener("keydown",event=>{if(!["ArrowLeft","ArrowRight"].includes(event.key))return;event.preventDefault();const width=Math.max(240,Math.min(320,(snapshot?.state?.railWidth || 280)+(event.key==="ArrowLeft"?-10:10)));if(snapshot)snapshot.state.railWidth=width;byId("workspace").style.setProperty("--rail-width",width+"px");resizer.setAttribute("aria-valuenow",String(width));layout();});
    resizer.addEventListener("pointerdown",event=>{const left=byId("member-rail").getBoundingClientRect().left;resizer.setPointerCapture(event.pointerId);const move=event=>{const width=Math.max(240,Math.min(320,event.clientX-left));byId("workspace").style.setProperty("--rail-width",width+"px");resizer.setAttribute("aria-valuenow",String(width));};const up=()=>{resizer.removeEventListener("pointermove",move);resizer.removeEventListener("pointerup",up);layout();};resizer.addEventListener("pointermove",move);resizer.addEventListener("pointerup",up);});
    if(window.jadeMethodEditor)editor=window.jadeMethodEditor.mount(byId("method-editor"),{postMessage:send});
    window.addEventListener("message",event=>{const value=event.data;if(!value||typeof value.command!=="string")return;if(value.revision!==undefined&&value.revision<revision)return;if(value.revision!==undefined)revision=value.revision;switch(value.command){case"loading":byId("workspace").setAttribute("aria-busy","true");break;case"workspace":render(value.snapshot,value.focusDetail);break;case"editorSnapshot":value.snapshot=editorSnapshot(value.snapshot);if(value.reset){unappliedDraft=false;pendingDraft=false;editor?.acceptRecovered?.(value.snapshot);notice("");}else editor?.update(value.snapshot);showSourceStatus(value.snapshot);if(snapshot){if(typeof value.snapshot?.dirty==="boolean")snapshot.document={...snapshot.document,dirty:value.snapshot.dirty};pendingDraft=editor?.hasPending?.() || false;text("source-status",snapshot.document?.dirty?"● Unsaved source":"Workspace source");updateSaveView();}break;case"copilotResult":showCopilotResult(value);break;case"copilotApplied":if(value.requestId===copilotRequestId){resetCopilot();editor?.focus?.();}break;case"saveState":if(value.status==="error")saveErrorMessage=value.message;if(value.status==="saved"&&saveErrorMessage){if(byId("notice").textContent===saveErrorMessage)notice("");saveErrorMessage=undefined;}saveMode=value.status;if(snapshot&&typeof value.dirty==="boolean")snapshot.document={...snapshot.document,dirty:value.dirty};if(value.status==="saved")pendingDraft=editor?.hasPending?.() || false;if(value.message)notice(value.message);updateSaveView();break;case"editorDraftRecovery":updateRecovery(value.draft);break;case"editorRejected":showUnappliedDraft();editor?.fail?.(value.message);notice(value.message);break;case"editorCompletions":editor?.complete?.(value.id,value.result);break;case"editorDiagnostics":editor?.diagnostics?.(value.items);break;case"memberDetail":if(value.id===selectedId)text("member-detail",value.preview?.text || value.preview?.reason || "Source details are not available for this member.");break;case"notice":notice(value.message);break;case"error":byId("workspace").setAttribute("aria-busy","false");text("failure-message",value.message);byId("failure").hidden=false;break;case"flushPendingEdits":Promise.resolve(editor?.flush?.()).then(()=>send({command:"pendingEditsReady",requestId:value.requestId,ok:true}),error=>{notice(error.message);send({command:"pendingEditsReady",requestId:value.requestId,ok:false});});break;case"prepareSelection":select(value.id);break;case"refresh":send({command:"retry"});break;}});
    window.addEventListener("unload",()=>{clearTimeout(searchTimer);clearTimeout(layoutTimer);editor?.dispose();});send({command:"ready"});
    return {render,dispose:()=>editor?.dispose()};
  }
  return {visibleGroups,ownsSearchShortcut,ownsInlineCopilotShortcut,copilotLineDiff,displayValue,sourcePath,sourceLabel,nextIndex,mount};
});
