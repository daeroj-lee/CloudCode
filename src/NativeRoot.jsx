import { invoke } from '@tauri-apps/api/core';
import { lazy, Suspense, useEffect, useState } from 'react';
import { prepareNativeIDE } from './desktop/native-ide-bridge';
import { rustDesktop } from './desktop/rust-bridge';
const Pet=lazy(()=>import('./NativePet'));
const CompanionSettings=lazy(()=>import('./NativeCompanionSettings'));
const Workbench = lazy(() => import('./RustWorkbench'));
const McpPanel = lazy(() => import('./NativeMcpPanel'));
const ComfyPanel = lazy(() => import('./NativeComfyPanel'));

export default function NativeRoot() {
  const [ready, setReady] = useState(null), [error, setError] = useState(''), [empty, setEmpty] = useState(false);
  const petView=new URLSearchParams(location.search).has('pet');
  const companionSettings=new URLSearchParams(location.search).has('companionSettings');
  const comfyView=new URLSearchParams(location.search).has('comfy');
  const mcpView = new URLSearchParams(location.search).has('mcp');
  const workbench = new URLSearchParams(location.search).has('workbench');
  useEffect(()=>{if(petView||companionSettings)return undefined;const refresh=()=>{void invoke('window_action',{action:'refresh_visibility'}).catch(()=>{});};document.addEventListener('visibilitychange',refresh);refresh();return()=>document.removeEventListener('visibilitychange',refresh);},[petView,companionSettings]);
  const load = async () => {
    try {
      setError('');
      const prepared = await prepareNativeIDE();
      if (!prepared.boot.profile.workspaces.length) { setEmpty(true); return; }
      const [{ default: IDE }, { default: FullIDE }] = await Promise.all([import('./CloudCodeIDE.jsx'), import('./RustFullIDE.jsx')]);
      setReady({ IDE, FullIDE, flush: prepared.flush }); setEmpty(false);
    } catch (error) { setError(String(error)); }
  };
  useEffect(() => { if (!workbench && !mcpView && !comfyView && !petView && !companionSettings) void load(); }, [workbench, mcpView, comfyView,petView,companionSettings]);
  if(petView)return <Suspense fallback={null}><Pet/></Suspense>;
  if(companionSettings)return <Suspense fallback={null}><CompanionSettings/></Suspense>;
  if(comfyView)return <Suspense fallback={<p>Loading ComfyUI...</p>}><ComfyPanel/></Suspense>;
  if (mcpView) return <Suspense fallback={<p>Loading MCP connections...</p>}><McpPanel /></Suspense>;
  if (workbench) return <Suspense fallback={<p>Loading migration workbench…</p>}><Workbench /></Suspense>;
  if (ready) return <ready.FullIDE IDE={ready.IDE} flush={ready.flush} />;
  return <main className="h-screen flex flex-col items-center justify-center gap-4 bg-neutral-950 text-neutral-200 font-sans"><h1>CloudCode</h1><p>Your workspaces, chats, and connections are stored locally.</p>{error && <p role="alert">{error}</p>}{empty ? <button className="rounded-lg bg-blue-600 p-3" onClick={() => { void rustDesktop.selectWorkspace().then(value => { if (value) return load(); }).catch(error => setError(String(error))); }}>Open workspace folder</button> : error ? <button onClick={() => void load()}>Retry startup</button> : <p>Loading native workspace…</p>}</main>;
}
