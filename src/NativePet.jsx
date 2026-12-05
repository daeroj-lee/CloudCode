import { useEffect, useState } from 'react';
import { invoke,Channel } from '@tauri-apps/api/core';
import { companionLayout } from '../desktop/companion-layout.mjs';

const emptyPreviewIdleMs = 15_000;
const expansionKey = 'cloudcode-companion-expanded';

function restoredExpansion() {
  try {
    return sessionStorage.getItem(expansionKey) === 'true';
  } catch {
    return false;
  }
}

function nativeCompanionLayout(anchor, settings, expanded, display, side) {
  // Keep the interactive region away from the compositor's top edge.
  const inset = Math.min(28, Math.max(0, display.height - 80));
  const area = { ...display, y: display.y + inset, height: display.height - inset };
  const layout = companionLayout(anchor, settings, expanded, area, side);
  return {
    ...layout,
    bounds: { ...layout.bounds, y: layout.bounds.y - inset, height: layout.bounds.height + inset },
    pet: { ...layout.pet, y: layout.pet.y + inset },
    chat: layout.chat && { ...layout.chat, y: layout.chat.y + inset },
  };
}

export default function NativePet(){
 const [View,setView]=useState(null),[error,setError]=useState('');
 useEffect(()=>{let alive=true,channel;const visibilityCallbacks=new Set();let nativeVisible=true,positioned=false,initialLayout=Promise.resolve(),lastBounds='',pendingRequest=null,pendingTimer;const callbacks=new Set();let state={expanded:restoredExpansion(),pending:false},anchor,drag,pointer={x:0,y:0};
 const fail=e=>{clearTimeout(pendingTimer);pendingRequest=null;state={...state,error:String(e),pending:false};callbacks.forEach(fn=>fn(state));};
 const action=(action,value=null)=>invoke('companion_action',{action,value}).catch(fail);
 let idleMemoryTimer;
 let memoryLow = false;
 let hadPreview = false;
 let needsPreviewReclaim = false;
 const setMemoryTarget = low => {
   if (memoryLow === low) return;
   memoryLow = low;
   void invoke('companion_action', { action:'memory_target', value:low }).catch(() => {});
 };
 const stopMemoryTimer = () => {
   clearTimeout(idleMemoryTimer);
   idleMemoryTimer = undefined;
 };
 const updateMemoryPolicy = (interaction = false) => {
   const hasMessages = Boolean(state.context?.messages?.length);
   if (state.expanded && hasMessages) {
     hadPreview = true;
     needsPreviewReclaim = true;
   }
   const idle = hadPreview && nativeVisible && state.expanded && state.context
     && !hasMessages && !state.pending && !state.context.busy && !state.context.approval && !state.approvalReview;
   if (!idle || interaction) {
     stopMemoryTimer();
     setMemoryTarget(false);
   }
   if (idle && !memoryLow && idleMemoryTimer === undefined) {
     idleMemoryTimer = setTimeout(() => {
       idleMemoryTimer = undefined;
       setMemoryTarget(true);
       if (needsPreviewReclaim) {
         needsPreviewReclaim = false;
         void invoke('companion_action', { action:'reclaim_idle_preview', value:null }).catch(() => {});
       }
     }, emptyPreviewIdleMs);
   }
 };
 callbacks.add(() => updateMemoryPolicy());
 visibilityCallbacks.add(() => updateMemoryPolicy());
 const onMemoryInteraction = () => updateMemoryPolicy(true);
 const memoryInteractionEvents = ['pointerdown', 'keydown', 'wheel'];
 for (const event of memoryInteractionEvents) {
   document.addEventListener(event,onMemoryInteraction,{capture:true,passive:true});
 }
 const layout=()=>{if(!state.settings)return;const areas=state.displays?.map(d=>d.area)||[];const fallback={x:screen.availLeft||0,y:screen.availTop||0,width:screen.availWidth,height:screen.availHeight};const point=anchor||(state.settings.position?{x:state.settings.position.x+190,y:state.settings.position.y+211}:null);const distance=a=>point?Math.max(a.x-point.x,0,point.x-a.x-a.width)**2+Math.max(a.y-point.y,0,point.y-a.y-a.height)**2:0;const area=areas.length?[...areas].sort((a,b)=>distance(a)-distance(b))[0]:fallback;anchor ||= state.settings.position?{x:state.settings.position.x+190,y:state.settings.position.y+211}:{x:area.x+area.width-30,y:area.y+area.height-19};const value=nativeCompanionLayout(anchor,state.settings,state.expanded,area,state.layout?.side);anchor=value.anchor;state={...state,layout:value};callbacks.forEach(fn=>fn(state));const bounds=JSON.stringify(value.bounds);if(bounds!==lastBounds||!positioned){lastBounds=bounds;const request=action('layout',{...value.bounds,hits:[value.pet,...(value.chat?[value.chat]:[])],show:!positioned});if(!positioned)initialLayout=request;positioned=true;}};
 const update=value=>{const reset=value.settings?.position===null&&state.settings?.position;if(reset)anchor=undefined;state={...state,...value};if(pendingRequest&&(state.context?.workspaceId!==pendingRequest.workspaceId||state.context?.busy||state.context?.messages?.some(m=>m.role==='user'&&m.content===pendingRequest.text))){pendingRequest=null;clearTimeout(pendingTimer);state={...state,pending:false};}if(nativeVisible)layout();};
 const move=e=>{pointer={x:e.screenX,y:e.screenY};};document.addEventListener('pointermove',move,true);document.addEventListener('pointerdown',move,true);
 const expand = expanded => {
   state = {...state,expanded};
   try {
     sessionStorage.setItem(expansionKey,String(expanded));
   } catch {
     // The panel can still expand when browser storage is unavailable.
   }
   layout();
 };
 globalThis.cloudCodeDesktop={isWindowVisible:()=>nativeVisible,onWindowVisibility:fn=>{visibilityCallbacks.add(fn);return()=>visibilityCallbacks.delete(fn);}};
 globalThis.cloudCodePet=Object.freeze({state:()=>state,onState:fn=>{callbacks.add(fn);return()=>callbacks.delete(fn);},expand,openCloudCode:()=>action('open'),reviewApproval:review=>invoke('companion_action',{action:'review_approval',value:review}),decideCommand:(review,approved)=>invoke('companion_action',{action:approved?'approve_command':'reject_command',value:review}),stop:()=>action('stop'),hide:()=>initialLayout.then(()=>action('hide')),passthrough:()=>{},beginDrag:()=>{drag={pointer:{...pointer},anchor:{...anchor}};},move:value=>{if(value.drag&&drag)anchor={x:drag.anchor.x+pointer.x-drag.pointer.x,y:drag.anchor.y+pointer.y-drag.pointer.y};else if(!value.drag)anchor=value;layout();},savePosition:()=>action('position',{x:Math.round(anchor.x-190),y:Math.round(anchor.y-211)}),submit:value=>{pendingRequest={workspaceId:value.workspaceId,text:value.text.trim()};state={...state,pending:true,error:''};callbacks.forEach(fn=>fn(state));clearTimeout(pendingTimer);pendingTimer=setTimeout(()=>fail('Open CloudCode to confirm whether the message was accepted before retrying.'),10000);return invoke('companion_submit',{workspaceId:value.workspaceId,text:value.text,revision:state.revision}).catch(error=>{fail(error);throw error;});}});
 void (async()=>{
   let receivedReview = false;
   channel=new Channel(value=>{
     if(value.kind==='visibility'){
       nativeVisible=value.visible;
       visibilityCallbacks.forEach(fn=>fn(nativeVisible));
       if(nativeVisible)layout();
     } else if(value.kind==='displays'){
       if(JSON.stringify(state.displays)!==JSON.stringify(value.displays)){
         state={...state,displays:value.displays};
         lastBounds='';
         if(nativeVisible)layout();
       }
     } else if(value.kind==='state') update(value.state);
     else if(value.kind==='approval-review'){
       receivedReview=true;
       update({approvalReview:value.review});
     }
   });
   await invoke('companion_subscribe',{channel});
   const initial=await invoke('companion_state');
   if(!alive)return;
   if(receivedReview) delete initial.approvalReview;
   update(initial);
   const module=await import('./DuckCompanion');
   if(alive)setView(()=>module.default);
 })().catch(e=>setError(String(e)));
 return()=>{alive=false;clearTimeout(pendingTimer);if(channel)channel.onmessage=()=>{};document.removeEventListener('pointermove',move,true);document.removeEventListener('pointerdown',move,true);for(const event of memoryInteractionEvents)document.removeEventListener(event,onMemoryInteraction,true);stopMemoryTimer();setMemoryTarget(false);delete globalThis.cloudCodePet;};
 },[]);
 return View?<View/>:<p role="alert">{error||'Loading companion...'}</p>;
}
