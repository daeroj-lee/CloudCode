import { useEffect, useState } from 'react';
import { Brain, Plus, Trash2 } from 'lucide-react';
import { companion } from './companion.js';

type Memory = { id: string; topic: string; content: string; scope: 'global' | 'workspace-local'; workspaceId: string | null; createdAt: string; updatedAt: string };
type Draft = Pick<Memory, 'topic' | 'content' | 'scope'>;
const emptyDraft: Draft = { topic: '', content: '', scope: 'workspace-local' };
const inputClass = 'w-full rounded-lg border border-white/10 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-blue-500';

export default function MemorySettings({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const [entries, setEntries] = useState<Memory[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [notice, setNotice] = useState('');
  const desktop = (globalThis as typeof globalThis & { cloudCodeDesktop?: {
    listMemories: (id: string) => Memory[];
    saveMemory: (entry: Draft & { workspaceId: string | null }, id?: string) => Memory;
    deleteMemory: (id: string) => void;
  } }).cloudCodeDesktop;
  const refresh = async () => {
    try {
      const entries = desktop ? desktop.listMemories(workspaceId) : (await companion(`memory/list?workspaceId=${encodeURIComponent(workspaceId)}`)).entries;
      setEntries(entries);
      setNotice('');
    }
    catch (error) { setNotice(error instanceof Error ? error.message : 'Could not load memories.'); }
  };
  useEffect(() => { refresh(); setSelectedId(''); setDraft(emptyDraft); }, [workspaceId]);
  const select = (entry: Memory) => { setSelectedId(entry.id); setDraft({ topic: entry.topic, content: entry.content, scope: entry.scope }); setNotice(''); };
  const save = async () => {
    try {
      const entry = { ...draft, workspaceId: draft.scope === 'global' ? null : workspaceId };
      if (desktop) desktop.saveMemory(entry, selectedId || undefined);
      else await companion('memory/save', { entry, ...(selectedId ? { id: selectedId } : {}) });
      await refresh(); setSelectedId(''); setDraft(emptyDraft); setNotice('Memory saved locally.');
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save memory.'); }
  };
  const remove = async () => {
    if (!selectedId || !window.confirm('Permanently delete this memory?')) return;
    try {
      if (desktop) desktop.deleteMemory(selectedId);
      else await companion('memory/delete', { id: selectedId });
      await refresh(); setSelectedId(''); setDraft(emptyDraft); setNotice('Memory deleted.');
    }
    catch (error) { setNotice(error instanceof Error ? error.message : 'Could not delete memory.'); }
  };

  return <div className="grid gap-5 xl:grid-cols-[minmax(220px,1fr)_minmax(280px,1.4fr)]">
    <section className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
      <div className="mb-3 flex items-center justify-between gap-2"><h4 className="flex items-center gap-2 font-medium text-white"><Brain className="h-4 w-4 text-blue-400" />Saved memories</h4><button type="button" onClick={() => { setSelectedId(''); setDraft(emptyDraft); }} className="rounded-lg border border-white/5 p-1.5 text-blue-400 hover:bg-white/5" aria-label="Add memory"><Plus className="h-4 w-4" /></button></div>
      {entries.length ? <div className="grid gap-1">{entries.map(entry => <button key={entry.id} type="button" onClick={() => select(entry)} className={`rounded-lg px-3 py-2 text-left ${selectedId === entry.id ? 'bg-blue-600 text-white' : 'text-neutral-300 hover:bg-white/5'}`}><span className="block truncate text-sm font-medium">{entry.topic}</span><span className="block text-[11px] opacity-70">{entry.scope === 'global' ? 'All workspaces' : workspaceName}</span></button>)}</div> : <p className="py-6 text-center text-sm text-neutral-500">No memories saved for this workspace.</p>}
    </section>
    <section className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
      <h4 className="mb-4 font-medium text-white">{selectedId ? 'Edit memory' : 'Add memory'}</h4>
      <div className="grid gap-4">
        <label className="grid gap-1.5 text-xs font-medium text-neutral-300">Topic<input className={inputClass} value={draft.topic} maxLength={120} onChange={event => setDraft({ ...draft, topic: event.target.value })} placeholder="Project architecture" /></label>
        <label className="grid gap-1.5 text-xs font-medium text-neutral-300">Fact or decision<textarea className={`${inputClass} min-h-32 resize-y`} value={draft.content} maxLength={4096} onChange={event => setDraft({ ...draft, content: event.target.value })} placeholder="A durable fact you want the assistant to remember" /></label>
        <label className="grid gap-1.5 text-xs font-medium text-neutral-300">Scope<select className={inputClass} value={draft.scope} onChange={event => setDraft({ ...draft, scope: event.target.value as Draft['scope'] })}><option value="workspace-local">This workspace: {workspaceName}</option><option value="global">All workspaces</option></select></label>
        <p className="text-xs text-neutral-500">Relevant memories are included with model requests. Avoid credentials and private data. You can edit or delete any entry here.</p>
        <div className="flex items-center justify-between gap-2"><button type="button" onClick={remove} disabled={!selectedId} className="flex items-center gap-1 rounded-lg px-2 py-2 text-sm text-red-400 hover:bg-red-500/10 disabled:opacity-30"><Trash2 className="h-4 w-4" />Delete</button><button type="button" onClick={save} disabled={!draft.topic.trim() || !draft.content.trim()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-40">Save memory</button></div>
        <p role="status" className="min-h-4 text-xs text-neutral-400">{notice}</p>
      </div>
    </section>
  </div>;
}
