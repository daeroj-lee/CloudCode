import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
type Entry = { id: string; topic: string; content: string; scope: string; workspaceId: string | null; location: string | null; revision: number; updatedAt: number };
const blank = () => ({ topic: '', content: '', scope: 'workspace-local' });
export default function NativeMemoryPanel({ workspaceId }: { workspaceId: string }) {
  const [entries, setEntries] = useState<Entry[]>([]), [draft, setDraft] = useState(blank), [editing, setEditing] = useState<Entry | null>(null);
  const [limit, setLimit] = useState(100);
  const [query, setQuery] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [deleting, setDeleting] = useState('');
  useEffect(() => { let alive = true; void invoke<Entry[]>('memory_list', { workspaceId }).then(value => { if (alive) setEntries(value); }).catch(error => { if (alive) setError(String(error)); }); return () => { alive = false; }; }, [workspaceId]);
  const refresh = async () => setEntries(await invoke<Entry[]>('memory_list', { workspaceId }));
  const save = async () => {
    setBusy(true); setError('');
    try { await invoke('memory_save', { workspaceId, draft: { ...draft, id: editing?.id || null, revision: editing?.revision || null } }); await refresh(); setDraft(blank()); setEditing(null); }
    catch (error) { setError(String(error)); } finally { setBusy(false); }
  };
  const remove = async (entry: Entry) => {
    setBusy(true); setError('');
    try { await invoke('memory_delete', { workspaceId, memoryId: entry.id, revision: entry.revision }); await refresh(); setDeleting(''); if (editing?.id === entry.id) { setEditing(null); setDraft(blank()); } }
    catch (error) { setError(String(error)); } finally { setBusy(false); }
  };
  return <section aria-label="Native AI Memory" className="space-y-3">
    <h3>AI Memory</h3><p className="text-xs text-neutral-400">Saved facts are scoped to this workspace and execution host, or shared globally. Keep passwords and API keys out of memory. Agent saves require approval; Plan Mode can only search.</p>
    <form className="workspace-dialog-fields" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Topic<input aria-label="Memory topic" maxLength={180} value={draft.topic} disabled={busy} onChange={event => setDraft({ ...draft, topic: event.target.value })} /></label>
      <label>Scope<select aria-label="Memory scope" value={draft.scope} disabled={busy} onChange={event => setDraft({ ...draft, scope: event.target.value })}><option value="workspace-local">This workspace and host</option><option value="global">All workspaces</option></select></label>
      <label>Fact or preference<textarea aria-label="Memory content" rows={4} value={draft.content} disabled={busy} onChange={event => setDraft({ ...draft, content: event.target.value })} /></label>
      <div className="workspace-dialog-actions"><button type="submit" disabled={busy || !draft.topic.trim() || !draft.content.trim()}>{editing ? 'Save memory changes' : 'Add memory'}</button>{editing && <button type="button" disabled={busy} onClick={() => { setEditing(null); setDraft(blank()); }}>Cancel edit</button>}</div>
    </form>
    {error && <p role="alert" className="text-red-300">{error}</p>}
    <label>Filter memories<input aria-label="Filter memories" value={query} onChange={event => { setQuery(event.target.value); setLimit(100); }} /></label>
    <div className="max-h-80 overflow-auto space-y-2">{entries.filter(entry => `${entry.topic} ${entry.content}`.toLowerCase().includes(query.toLowerCase())).slice(0, limit).map(entry => <article key={entry.id} className="rounded-xl border border-white/5 bg-neutral-900/50 p-3">
      <strong>{entry.topic}</strong><small className="block text-neutral-400">{entry.scope} · {entry.location || 'All hosts'} · {new Date(entry.updatedAt * 1000).toLocaleString()}</small><p className="whitespace-pre-wrap">{entry.content}</p>
      <div className="workspace-dialog-actions"><button disabled={busy} onClick={() => { setEditing(entry); setDraft({ topic: entry.topic, content: entry.content, scope: entry.scope }); }}>Edit memory</button>{deleting === entry.id ? <><button disabled={busy} onClick={() => void remove(entry)}>Confirm delete</button><button disabled={busy} onClick={() => setDeleting('')}>Keep memory</button></> : <button disabled={busy} onClick={() => setDeleting(entry.id)}>Delete memory</button>}</div>
    </article>)}{entries.length > limit && <button onClick={() => setLimit(value => value + 100)}>Load more memories</button>}{!entries.length && <p>No memories saved in this preview yet.</p>}</div>
  </section>;
}
