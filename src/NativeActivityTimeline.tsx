import {useEffect,useState} from 'react';
import ActivityTimeline from './ActivityTimeline';
import type {NativeActivity} from './desktop/native-runtime';
export default function NativeActivityTimeline({activity,live=false,onStop,onDistill}:{activity:NativeActivity;live?:boolean;onStop?:()=>void;onDistill?:()=>void}){
 const [open,setOpen]=useState(false),[elapsed,setElapsed]=useState(activity.durationMs);
 useEffect(()=>{setElapsed(activity.durationMs);if(!live)return;const started=Date.now();const update=()=>{if(!document.hidden)setElapsed(activity.durationMs+Date.now()-started);};const timer=setInterval(update,1000);document.addEventListener('visibilitychange',update);return()=>{clearInterval(timer);document.removeEventListener('visibilitychange',update);};},[live,activity.durationMs]);
 useEffect(()=>{setOpen(false);},[live]);
 return live?<ActivityTimeline compact steps={activity.steps.map(step=>step.status==='running'?{...step,durationMs:step.durationMs+Math.max(0,elapsed-activity.durationMs)}:step)} state="working" elapsedMs={elapsed} open={open} onToggle={setOpen} onStop={onStop}/>:<><ActivityTimeline record={activity}/>{onDistill && <button type="button" className="cc-btn cc-btn-secondary" onClick={onDistill}>Distill into a @skill</button>}</>;
}
