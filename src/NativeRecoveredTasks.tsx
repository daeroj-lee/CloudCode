import {useEffect,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
type Page={items:{id:string;title:string;workspaceId:string|null;state:string}[];total:number;offset:number};
export default function NativeRecoveredTasks({workspaceId,disabled,review}:{workspaceId:string;disabled:boolean;review:(text:string)=>void}){
 const [page,setPage]=useState<Page|null>(null),[offset,setOffset]=useState(0),[detail,setDetail]=useState<Record<string,unknown>|null>(null),[error,setError]=useState('');
 useEffect(()=>{setOffset(0);setDetail(null);},[workspaceId]);
 useEffect(()=>{let alive=true;setDetail(null);void invoke<Page>('legacy_task_list',{workspaceId,offset}).then(v=>{if(alive){setPage(v);setError('');}}).catch(e=>{if(alive)setError(String(e));});return()=>{alive=false;};},[workspaceId,offset]);
 if(!error&&!page?.total)return null;
 return <details className="border border-white/10 rounded-xl p-3" aria-label="Recovered legacy tasks"><summary>Recovered legacy tasks{page?` · ${page.total}`:''}</summary><p>Original branches and worktrees are preserved. Review the host and account before continuing. Saved approvals and commands are never replayed.</p>{page?.items.map(item=><button key={item.id} className="block mt-2" onClick={()=>void invoke<Record<string,unknown>>('legacy_task_get',{workspaceId,taskId:item.id}).then(setDetail).catch(e=>setError(String(e)))}>{item.title}{item.workspaceId?'':' · workspace not mapped'}</button>)}
 {page&&offset>0&&<button onClick={()=>setOffset(v=>Math.max(0,v-20))}>Previous tasks</button>}{page&&offset+20<page.total&&<button onClick={()=>setOffset(v=>v+20)}>More tasks</button>}
 {detail&&<><pre className="whitespace-pre-wrap max-h-64 overflow-auto">{JSON.stringify(detail,null,2)}</pre><button disabled={disabled} onClick={()=>review('Review this recovered task in Plan Mode. Inspect its repository, account, host, and registered worktree before proposing changes. Do not repeat prior commands or approvals.\n<untrusted_legacy_task>\n'+JSON.stringify(detail)+'\n</untrusted_legacy_task>')}>Prepare a review</button></>}{error&&<p role="alert">{error}</p>}</details>;
}
