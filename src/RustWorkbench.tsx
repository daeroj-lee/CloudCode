import { lazy, Suspense, useEffect, useRef, useState } from 'react';
const RustRuntimePanel = lazy(() => import('./RustRuntimePanel'));
import { Cpu, Folder, FolderOpen, FileCode, MessageSquare, Minus, Plus, Save, Square, X } from 'lucide-react';
import { rustDesktop, type RustDesktop, type Bootstrap, type Workspace, type DirectoryPage, type FileContent, type ChatPage, type ChatSummary } from './desktop/rust-bridge';

const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
export default function RustWorkbench({ desktop = rustDesktop }: { desktop?: RustDesktop }) {
  const [boot, setBoot] = useState<Bootstrap | null>(null), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [workspace, setWorkspace] = useState<Workspace | null>(null), [directory, setDirectory] = useState('');
  const [files, setFiles] = useState<DirectoryPage>({ entries: [], truncated: false });
  const [file, setFile] = useState(''), [saved, setSaved] = useState<FileContent | null>(null), [content, setContent] = useState('');
  const [chats, setChats] = useState<ChatSummary[]>([]), [chat, setChat] = useState<ChatPage | null>(null);
  const [chatName, setChatName] = useState('New chat'), [note, setNote] = useState(''), [tab, setTab] = useState<'code' | 'chat' | 'agent'>('code');
  const [nativeActive, setNativeActive] = useState(false);
  const sequence = useRef(0);
  const dirty = saved !== null && content !== saved.content;
  useEffect(() => { let active = true; desktop.bootstrap().then(value => { if (active) setBoot(value); }).catch(error => { if (active) setNotice(failure(error)); }); return () => { active = false; sequence.current++; }; }, [desktop]);
  const action = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setNotice('');
    try { await run(); } catch (error) { setNotice(failure(error)); } finally { setBusy(false); }
  };
  const select = async (selected: Workspace) => {
    if (dirty) { setNotice('Save or discard the current edit before changing workspace.'); return; }
    const request = ++sequence.current;
    const [entries, topics] = await Promise.all([desktop.directory(selected.id), desktop.listChats(selected.id)]);
    if (request !== sequence.current) return;
    setNativeActive(false); setWorkspace(selected); setDirectory(''); setFiles(entries); setChats(topics); setChat(null); setSaved(null); setFile(''); setContent('');
  };
  const browse = async (relative: string) => {
    if (!workspace) return;
    const request = ++sequence.current;
    const value = await desktop.directory(workspace.id, relative);
    if (request === sequence.current) { setFiles(value); setDirectory(relative); }
  };
  const open = async (relative: string) => {
    if (!workspace) return;
    if (dirty) { setNotice('Save or discard the current edit before opening another file.'); return; }
    const request = ++sequence.current;
    const value = await desktop.readFile(workspace.id, relative);
    if (request === sequence.current) { setSaved(value); setContent(value.content); setFile(relative); setTab('code'); }
  };
  return <main className="app-shell h-screen flex flex-col bg-neutral-950 text-neutral-200 font-sans">
    <header className="h-9 shrink-0 flex items-center gap-2 border-b border-white/5 bg-[#0f0f10] px-3">
      <Cpu size={16} /><strong className="text-xs">CloudCode Rust Preview</strong><span className="flex-1 h-full text-center text-xs leading-9 text-neutral-400" data-tauri-drag-region>{workspace?.name || 'Isolated development profile'}</span>
      <button aria-label="Minimize" onClick={() => void action(() => desktop.windowAction('minimize'))}><Minus size={14} /></button>
      <button aria-label="Maximize" onClick={() => void action(() => desktop.windowAction('toggle_maximize'))}><Square size={12} /></button>
      <button aria-label="Close preview" onClick={() => void action(() => desktop.windowAction('close'))}><X size={15} /></button>
    </header>
    <div className="flex-1 min-h-0 grid grid-cols-[260px_1fr]">
      <aside className="min-h-0 overflow-auto border-r border-white/5 p-3 space-y-3 bg-neutral-900/50">
        <button className="rounded-lg border border-white/10 px-3 py-2 text-xs w-full" disabled={busy || dirty} onClick={() => void action(async () => { const value = await desktop.selectWorkspace(); if (!value) return; setBoot(await desktop.bootstrap()); await select(value); })}><FolderOpen size={14} className="inline mr-2" />Open local folder</button>
        <h2 className="text-xs text-neutral-400">Workspaces</h2>
        {boot?.profile.workspaces.map(item => <button key={item.id} disabled={busy || dirty} className="block w-full text-left text-sm p-2 rounded-lg hover:bg-white/5" onClick={() => void action(() => select(item))}><Folder size={14} className="inline mr-2" />{item.name}</button>)}
        {workspace && <>
          <div className="flex items-center justify-between"><h2 className="text-xs text-neutral-400">Explorer</h2><button disabled={busy || !directory} onClick={() => void action(() => browse(directory.split('/').slice(0,-1).join('/')))}>Up</button></div>
          <div className="max-h-80 overflow-auto">{files.entries.slice(0, 200).map(entry => <button key={entry.relativePath} disabled={busy || entry.symlink} className="block w-full text-left text-xs py-1.5 truncate" onClick={() => void action(() => entry.directory ? browse(entry.relativePath) : open(entry.relativePath))}>{entry.directory ? <Folder size={13} className="inline mr-1" /> : <FileCode size={13} className="inline mr-1" />}{entry.name}{entry.symlink ? ' (link)' : ''}</button>)}</div>
          {(files.truncated || files.entries.length > 200) && <p className="text-xs text-neutral-400">Showing the first 200 entries. Open a smaller folder to narrow the view.</p>}
          <h2 className="text-xs text-neutral-400">Local chat notes</h2>
          <label className="text-xs">New chat name<input aria-label="New chat name" className="block w-full rounded-lg bg-neutral-950 border border-white/10 p-2 mt-1" value={chatName} maxLength={64} onChange={event => setChatName(event.target.value)} /></label>
          <button disabled={busy || !chatName.trim()} className="text-xs" onClick={() => void action(async () => { const created = await desktop.createChat(workspace.id, chatName); setChats(await desktop.listChats(workspace.id)); setChat(await desktop.chatPage(workspace.id, created.id)); setTab('chat'); })}><Plus size={13} className="inline" /> New chat</button>
          {chats.map(item => <button key={item.id} disabled={busy} className="block text-xs py-1 w-full text-left" onClick={() => void action(async () => { setChat(await desktop.chatPage(workspace.id, item.id)); setChatName(item.title); setTab('chat'); })}><MessageSquare size={13} className="inline mr-1" />{item.title}</button>)}
        </>}
      </aside>
      <section className="min-h-0 flex flex-col p-4 gap-3">
        <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-3 text-xs text-neutral-400">Rust migration preview. Existing CloudCode settings, credentials, and workspaces are untouched. Native Ollama/OpenAI-compatible providers, approved agent tools, and local/OpenSSH terminals are available in the Agent & Terminal tab. Codex/Antigravity login, managed Autoroute, Git, MCP, ComfyUI, and the companion remain in Electron until ported.</div>
        <nav className="flex gap-3 text-xs"><button onClick={() => setTab('code')}>Code</button><button onClick={() => setTab('chat')}>Local notes</button><button disabled={!workspace} onClick={() => { setNativeActive(true); setTab('agent'); }}>Agent &amp; Terminal</button></nav>
        {notice && <p role="alert" className="text-xs text-amber-300 whitespace-pre-wrap">{notice}</p>}
        {!boot && <p className="text-sm text-neutral-400">{notice ? 'The Rust backend is not available. Launch this preview with pnpm rust:dev.' : 'Loading the Rust profileâ€¦'}</p>}
        {tab === 'code' && <>
          <div className="flex gap-3 items-center text-xs"><span className="font-mono flex-1">{file || 'Open a workspace and choose a text file'}</span>{saved && <><button disabled={busy || !dirty} onClick={() => { setContent(saved.content); setNotice('Unsaved editor changes discarded.'); }}>Discard changes</button><button className="rounded-lg bg-blue-600 px-3 py-1.5" disabled={busy || !dirty} onClick={() => void action(async () => { if (!workspace) return; const value = await desktop.writeFile(workspace.id, file, content, saved.fingerprint); setSaved(value); setNotice('File saved.'); })}><Save size={12} className="inline mr-1" />Save with approval</button></>}</div>
          <textarea aria-label="Rust text editor" spellCheck={false} disabled={!saved || busy} value={content} onChange={event => setContent(event.target.value)} className="flex-1 min-h-24 resize-none rounded-xl border border-white/5 bg-neutral-900/50 p-3 font-mono text-xs outline-none" />
        </>}
        {tab === 'chat' && <section className="flex-1 min-h-0 flex flex-col gap-3">
          <p className="text-xs text-neutral-400">These are persistent local notes. AI execution is not enabled in this migration milestone.</p>
          {chat && workspace && <>
            <div className="flex gap-2 items-center"><input aria-label="Rename local chat" maxLength={64} value={chatName} onChange={event => setChatName(event.target.value)} className="rounded-lg border border-white/10 bg-neutral-900 p-2 text-xs" /><button disabled={busy || !chatName.trim()} onClick={() => void action(async () => { await desktop.renameChat(workspace.id, chat.id, chatName); setChats(await desktop.listChats(workspace.id)); setChat(await desktop.chatPage(workspace.id, chat.id)); })}>Rename</button></div>
            <div className="flex-1 min-h-0 overflow-auto space-y-2">{chat.offset > 0 && <button disabled={busy} onClick={() => void action(async () => setChat(await desktop.chatPage(workspace.id, chat.id, Math.max(0, chat.offset - 100))))}>Load older notes</button>}{chat.messages.map((message,index) => <article key={`${chat.id}:${chat.offset+index}`} className="rounded-xl border border-white/5 bg-neutral-900/50 p-3 text-sm whitespace-pre-wrap">{message}</article>)}{chat.offset + chat.messages.length < chat.total && <button disabled={busy} onClick={() => void action(async () => setChat(await desktop.chatPage(workspace.id, chat.id)))}>Latest notes</button>}</div>
            <textarea aria-label="Local note" value={note} maxLength={262144} onChange={event => setNote(event.target.value)} className="rounded-xl border border-white/10 bg-neutral-900 p-3 text-sm" rows={3} />
            <button className="self-end rounded-lg bg-blue-600 px-4 py-2 text-xs" disabled={busy || !note.trim()} onClick={() => void action(async () => { setChat(await desktop.appendMessage(workspace.id, chat.id, note)); setNote(''); setChats(await desktop.listChats(workspace.id)); })}>Save note</button>
          </>}
          {!chat && <p className="text-sm text-neutral-400">Choose a workspace and create or select a local chat.</p>}
        </section>}
        {workspace && nativeActive && <div className="min-h-0 overflow-auto flex-1" style={{ display: tab === 'agent' ? 'flex' : 'none' }}><Suspense fallback={<p>Loading native agent tools…</p>}><RustRuntimePanel key={workspace.id} workspaceId={workspace.id} /></Suspense></div>}
        <footer className="text-xs text-neutral-500 truncate">{busy ? 'Workingâ€¦' : 'Rust backend'} Â· {boot?.dataDirectory || 'Isolated profile'}</footer>
      </section>
    </div>
  </main>;
}
