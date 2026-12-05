import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { rustDesktop } from './desktop/rust-bridge';
import { listen } from '@tauri-apps/api/event';
const NativeRuntimePanel = lazy(() => import('./RustRuntimePanel'));
const NativeGitConnections = lazy(() => import('./NativeGitConnections'));
const NativeRepositories = lazy(() => import('./NativeRepositories'));
const NativeSourceControl=lazy(()=>import('./NativeSourceControl'));
const NativeMemoryPanel = lazy(() => import('./NativeMemoryPanel'));
const NativeMcpPanel = lazy(() => import('./NativeMcpPanel'));
const NativeUpdatesPanel=lazy(()=>import('./NativeUpdatesPanel'));
const NativeCompanionSettings=lazy(()=>import('./NativeCompanionSettings'));
const WindowsUseSettings = lazy(() => import('./WindowsUseSettings'));
const NativeComfyPanel = lazy(() => import('./NativeComfyPanel'));

export default function RustFullIDE({ IDE, flush }) {
  const [showGit, setShowGit] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showMcp, setShowMcp] = useState(false);
  const [showComfy,setShowComfy]=useState(false);
  const [showCompanion,setShowCompanion]=useState(false);
  const [showUpdates,setShowUpdates]=useState(false);
  const [showWindowsUse,setShowWindowsUse]=useState(false);
  const [terminalHost, setTerminalHost] = useState(null), [settings, setSettings] = useState(false), [error, setError] = useState('');
  const [approvalReview, setApprovalReview] = useState(null);
  useEffect(() => {
    let mounted = true;
    const subscription = listen('native-companion-review-approval', ({ payload }) => {
      if (!mounted) return;
      setSettings(false);
      setApprovalReview(payload);
    });
    void subscription.catch(reason => { if (mounted) setError(String(reason)); });
    return () => { mounted = false; void subscription.then(unlisten => unlisten()).catch(() => {}); };
  }, []);
  useEffect(() => {
    const failure = event => setError(event.detail);
    window.addEventListener('cloudcode-native-storage-error', failure);
    const update = () => { const element = document.querySelector('[data-native-terminal-slot]'); setTerminalHost(current => current === element ? current : element); };
    const observer = new MutationObserver(update); observer.observe(document.body, { childList: true, subtree: true }); update();
    return () => { observer.disconnect(); window.removeEventListener('cloudcode-native-storage-error', failure); };
  }, []);
  const windowAction = useCallback(async action => { try { if (action === 'close') await flush(); await rustDesktop.windowAction(action); } catch (error) { setError(String(error)); } }, [flush]);
  const native = useMemo(() => ({
    windowAction,
    source: props => <Suspense fallback={<p>Loading Source Control…</p>}><NativeSourceControl {...props}/></Suspense>,
    repositories: props => <Suspense fallback={<p>Loading repositories…</p>}><NativeRepositories {...props} /></Suspense>,
    assistant: props => <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden p-3"><Suspense fallback={<p>Loading native providers…</p>}><NativeRuntimePanel key={props.workspaceId} {...props} terminalHost={terminalHost} /></Suspense></div>,
    terminal: () => <div data-native-terminal-slot className="cc-native-controls flex-1 min-h-0 overflow-auto p-2 space-y-2 text-xs"><p className="text-neutral-400">Native terminal · Open a terminal tab from the AI Assistant controls.</p></div>,
    settings: workspaceId => { setShowMemory(false); setShowGit(false); setSettings(workspaceId); }
  }), [terminalHost, windowAction]);
  return <><IDE native={native} approvalReview={approvalReview} />
    {error && <div role="alert" className="fixed top-12 left-1/3 z-50 rounded-xl border border-red-500/20 bg-neutral-900 p-3 text-sm text-red-300">Preferences could not be saved: {error}<button onClick={() => setError('')}>Dismiss</button></div>}
    {settings && <div className="consult-overlay"><section className="workspace-dialog cc-native-settings" role="dialog" aria-modal="true" aria-label="Native IDE settings" onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented && event.target.closest('[role="dialog"]') === event.currentTarget) {
        event.preventDefault();
        setSettings(false);
      }
    }}><div className="workspace-dialog-header"><h3>CloudCode · Settings</h3></div><div className="workspace-dialog-fields">
      <div className="cc-settings-group">
        <span className="cc-settings-group-title">Models and agents</span>
        <button className="cc-btn cc-btn-primary" autoFocus onClick={() => { setSettings(false); window.dispatchEvent(new Event('cloudcode-open-model-settings')); }}>AI connections</button>
        <button className="cc-btn cc-btn-secondary" onClick={()=>{setSettings(false);window.dispatchEvent(new Event('cloudcode-open-agent-settings'));}}>Agents and skills</button>
        <button className="cc-btn cc-btn-secondary" onClick={() => {setShowMemory(value => !value);setShowGit(false);}}>AI Memory</button>{showMemory && <Suspense fallback={<p>Loading memory…</p>}><NativeMemoryPanel key={settings} workspaceId={settings} /></Suspense>}
      </div>
      <div className="cc-settings-group">
        <span className="cc-settings-group-title">Workspace and integrations</span>
        <button className="cc-btn cc-btn-secondary" onClick={() => {setShowGit(value => !value);setShowMemory(false);}}>Git Connections</button>{showGit && <Suspense fallback={<p>Loading Git connections…</p>}><NativeGitConnections /></Suspense>}
        <button className="cc-btn cc-btn-secondary" onClick={() => {setShowMcp(value => !value);setShowGit(false);setShowMemory(false);}}>MCP Connections</button>{showMcp && <Suspense fallback={<p>Loading MCP connections...</p>}><NativeMcpPanel /></Suspense>}
        <button className="cc-btn cc-btn-secondary" onClick={()=>setShowComfy(value=>!value)}>ComfyUI</button>{showComfy&&<Suspense fallback={<p>Loading ComfyUI...</p>}><NativeComfyPanel/></Suspense>}
      </div>
      <div className="cc-settings-group">
        <span className="cc-settings-group-title">App and system</span>
        <button className="cc-btn cc-btn-secondary" onClick={()=>setShowCompanion(v=>!v)}>Desktop Companion</button>{showCompanion&&<Suspense fallback={<p>Loading companion...</p>}><NativeCompanionSettings/></Suspense>}
        {/Windows/i.test(navigator.userAgent) && <><button className="cc-btn cc-btn-secondary" onClick={()=>setShowWindowsUse(value=>!value)}>Windows GUI Automation</button>{showWindowsUse && <Suspense fallback={<p>Loading Windows settings…</p>}><WindowsUseSettings /></Suspense>}</>}
        <button className="cc-btn cc-btn-secondary" onClick={()=>setShowUpdates(v=>!v)}>App Updates</button>{showUpdates&&<Suspense fallback={<p>Loading update status...</p>}><NativeUpdatesPanel/></Suspense>}
      </div>
      <button className="cc-btn cc-btn-secondary" onClick={() => setSettings(false)}>Close</button>
    </div></section></div>}
  </>;
}
