import { useEffect, useState, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { AgentContextSelection } from './desktop/native-runtime';
type Skill={id:string;tag:string;prompt:string;description:string;revision:number};
type Catalog={agents:{id:string;name:string}[];skills:Skill[];builtinSkills:{tag:string;prompt:string}[];defaults:AgentContextSelection};
type Draft={id:string|null;tag:string;prompt:string;description:string;revision:number|null};
const blank=():Draft=>({id:null,tag:'',prompt:'',description:'',revision:null});
export default function NativeAgentContext({value,changed,disabled,privacyChanged,compactSection}:{value:AgentContextSelection|null;changed:(value:AgentContextSelection)=>void;disabled:boolean;privacyChanged:()=>void;compactSection?:'agent'|'skills'}){
 const root=useRef<HTMLDetailsElement>(null);
 useEffect(()=>{const open=()=>{if(root.current)root.current.open=true;};window.addEventListener('cloudcode-open-agent-settings',open);return()=>window.removeEventListener('cloudcode-open-agent-settings',open);},[]);
 const [catalog,setCatalog]=useState<Catalog|null>(null),[draft,setDraft]=useState<Draft>(blank),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[localOnly,setLocalOnly]=useState(false);
 useEffect(()=>{let alive=true;void Promise.all([invoke<Catalog>('agent_context_catalog'),invoke<Record<string,string>>('ide_settings')]).then(([v,settings])=>{if(alive){setCatalog(v);setLocalOnly(settings['cloudcode-local-only']==='true');}}).catch(e=>{if(alive)setNotice(String(e));});return()=>{alive=false;};},[]);
 useEffect(() => {
   let alive = true;
   const reload = () => void invoke<Catalog>('agent_context_catalog').then(next => { if (alive) setCatalog(next); }).catch(error => { if (alive) setNotice(String(error)); });
   window.addEventListener('cloudcode-skills-updated', reload);
   return () => { alive = false; window.removeEventListener('cloudcode-skills-updated', reload); };
 }, []);
 const current=value||catalog?.defaults;
 const perform=async(work:()=>Promise<void>)=>{setBusy(true);setNotice('');try{await work();}catch(e){setNotice(String(e));}finally{setBusy(false);}};
 const refresh=(next:Catalog)=>{setCatalog(next);if(current)changed({...current,skills:current.skills.flatMap(tag=>{if(tag==='doublecheck')return [tag];const old=catalog?.skills.find(s=>s.tag===tag);const updated=next.skills.find(s=>s.id===old?.id||s.tag===tag);return updated?[updated.tag]:[];})});};
 return <details ref={root} open={compactSection ? true : undefined} data-compact-section={compactSection} className="rounded-xl border border-white/10 p-3" aria-label="Agent and skills"><summary>Agent and skills{current?` · ${current.agent.replace('agency-','').replaceAll('-',' ')}`:''}</summary>
 {current&&catalog&&<fieldset disabled={disabled||busy} className="grid gap-3 mt-3"><label className="native-agent-choice">Agent profile<select aria-label="Agent profile" className="block w-full bg-neutral-950 p-2" value={current.agent||'agency-general-assistant'} onChange={e=>changed({...current,agent:e.target.value})}>{catalog.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
 <div className="native-skill-choices">Task skills{[...catalog.builtinSkills,...catalog.skills].map(s=><label className="block" key={s.tag}><input type="checkbox" aria-label={`Use skill ${s.tag}`} checked={current.skills.includes(s.tag)} onChange={e=>changed({...current,skills:e.target.checked?[...current.skills,s.tag]:current.skills.filter(t=>t!==s.tag)})}/> @{s.tag}</label>)}</div>
 <label><input type="checkbox" aria-label="Local-only privacy" checked={localOnly} onChange={e=>{const enabled=e.target.checked;void perform(async()=>{const storage=(globalThis as typeof globalThis & {cloudCodeStorage?:{setItem:(key:string,value:string)=>Promise<void>}}).cloudCodeStorage;if(storage)await storage.setItem('cloudcode-local-only',String(enabled));else await invoke('ide_setting_write',{key:'cloudcode-local-only',value:String(enabled)});setLocalOnly(enabled);privacyChanged();});}}/> Local AI only — disable cloud models and built-in web access</label>
 <label><input type="checkbox" aria-label="Allow approved public web reads" disabled={localOnly} checked={current.web&&!localOnly} onChange={e=>changed({...current,web:e.target.checked})}/> Public web search and reading — approve each request</label><p className="text-neutral-400">Agent and skill choices are saved with each task. Resume keeps its original instructions. Web access stays off in local-only mode. You can also select skills with @tags and profiles with @agent-name in your message.</p>
 <button onClick={()=>void perform(async()=>{const next=await invoke<Catalog>('agent_context_defaults',{selection:current});setCatalog(next);setNotice('Default agent and skills saved.');})}>Save as default</button>
 <details className="native-skill-choices"><summary>Manage custom skills</summary>{catalog.skills.map(s=><div className="flex gap-2 mt-2" key={s.id}><span>@{s.tag}<small className="block text-neutral-400">{s.description}</small></span><button onClick={()=>setDraft({...s})}>Edit</button><button onClick={()=>void perform(async()=>{refresh(await invoke<Catalog>('agent_skill_delete',{id:s.id,revision:s.revision}));if(draft.id===s.id)setDraft(blank());})}>Delete</button></div>)}
 <label className="block mt-2">Skill tag<input aria-label="Custom skill tag" className="block w-full bg-neutral-950 p-2" maxLength={32} value={draft.tag} onChange={e=>setDraft({...draft,tag:e.target.value})}/></label>
 <label className="block">Short description (shown to agent at rest)<input aria-label="Custom skill description" className="block w-full bg-neutral-950 p-2" maxLength={160} placeholder="e.g., Strict code review checklist for Rust and TypeScript" value={draft.description} onChange={e=>setDraft({...draft,description:e.target.value})}/></label>
 <label className="block">Instructions<textarea aria-label="Custom skill instructions" className="block w-full bg-neutral-950 p-2" rows={5} value={draft.prompt} onChange={e=>setDraft({...draft,prompt:e.target.value})}/></label>
 <button disabled={!draft.tag.trim()||!draft.prompt.trim()} onClick={()=>void perform(async()=>{const next=await invoke<Catalog>('agent_skill_save',{draft});refresh(next);setDraft(blank());setNotice('Skill saved.');})}>{draft.id?'Update skill':'Add skill'}</button>{draft.id&&<button onClick={()=>setDraft(blank())}>Cancel edit</button>}</details></fieldset>}
 {notice&&<p role="status" className="text-amber-300 whitespace-pre-wrap">{notice}</p>}
 </details>;
}
