import { useCallback, useEffect, useRef, useState } from 'react';

export default function PullRequests({ connection, repository, sourceBranch = '', targetBranch = '', allowCreate = false }) {
  const [items, setItems] = useState([]), [detail, setDetail] = useState(null), [state, setState] = useState('open');
  const [page, setPage] = useState(1), [nextPage, setNextPage] = useState(null), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [creating, setCreating] = useState(false), [draft, setDraft] = useState({ title: '', body: '', sourceBranch, targetBranch, draft: true });
  const request = useRef(0);
  const label = connection.provider === 'github' ? 'Pull Requests' : 'Merge Requests';
  const load = useCallback(async (requestedPage = 1) => {
    const id = ++request.current; setBusy(true); setNotice(''); setDetail(null);
    try {
      const value = await globalThis.cloudCodeDesktop.listForgeChangeRequests(connection, repository, { state, page: requestedPage });
      if (id === request.current) { setItems(value.requests); setNextPage(value.nextPage); setPage(requestedPage); }
    } catch (error) { if (id === request.current) setNotice(error.message); }
    finally { if (id === request.current) setBusy(false); }
  }, [connection.provider, connection.host, connection.profile, repository, state]);
  useEffect(() => { void load(); return () => { request.current++; }; }, [load]);
  const open = async item => {
    const id = ++request.current; setBusy(true); setNotice('');
    try { const value = await globalThis.cloudCodeDesktop.getForgeChangeRequest(connection, repository, item.number); if (id === request.current) setDetail(value); }
    catch (error) { if (id === request.current) setNotice(error.message); }
    finally { if (id === request.current) setBusy(false); }
  };
  return <section className="pull-requests p-4" aria-label={label}>
    <header className="mb-3 flex flex-wrap items-center gap-2"><h3 className="flex-1">{label}</h3>
      {!detail && <><select aria-label="Pull request state" value={state} disabled={busy} onChange={event => setState(event.target.value)}><option value="open">Open</option><option value="closed">Closed</option><option value="all">All</option></select>
      <button disabled={busy} onClick={() => void load(page)}>Refresh</button>
      </>}{allowCreate && <button disabled={busy} onClick={() => setCreating(true)}>New {connection.provider === 'github' ? 'pull request' : 'merge request'}</button>}
    </header>
    <p className="mb-3 text-xs text-neutral-400">{repository} · {connection.profile || 'Default'} · {connection.host}</p>
    {notice && <p role="alert" className="mb-3 text-xs text-neutral-400">{notice}</p>}
    {busy && <p role="status">Loading…</p>}
    {!detail && !busy && !items.length && !notice && <p>No {state === 'all' ? '' : `${state} `}{label.toLowerCase()}.</p>}
    {!detail && items.map(item => <button key={item.id} disabled={busy} onClick={() => void open(item)} className="block w-full border-b border-white/5 py-3 text-left"><strong>#{item.number} {item.title}</strong><small className="block text-neutral-400">{item.draft ? 'Draft · ' : ''}{item.state} · {item.sourceBranch} → {item.targetBranch} · {item.author}</small></button>)}
    {!detail && <div className="mt-3 flex gap-2"><button disabled={busy || page === 1} onClick={() => void load(page - 1)}>Previous</button><button disabled={busy || !nextPage} onClick={() => void load(nextPage)}>Next</button></div>}
    {detail && <article className="mt-4 rounded-xl border border-white/5 bg-neutral-900/50 p-4"><button onClick={() => { request.current++; setBusy(false); setDetail(null); setNotice(''); }}>Back to {label.toLowerCase()}</button><h3>#{detail.number} {detail.title}</h3><p className="whitespace-pre-wrap">{detail.body || 'No description.'}</p><a href={detail.url} target="_blank" rel="noreferrer">View on {connection.provider === 'github' ? 'GitHub' : 'GitLab'}</a><h4 className="mt-3">Discussion</h4>{detail.comments?.map(comment => <div className="mt-2" key={comment.id}><strong>{comment.author}</strong><p className="whitespace-pre-wrap">{comment.body}</p></div>)}</article>}
    {creating && <div className="consult-overlay" role="presentation"><form className="workspace-dialog" role="dialog" aria-modal="true" aria-label={connection.provider === 'github' ? 'New pull request' : 'New merge request'} onSubmit={async event => {
      event.preventDefault(); if (busy) return;
      const id = ++request.current; setBusy(true); setNotice('');
      try {
        const result = await globalThis.cloudCodeDesktop.mutateForge(connection, 'change-request', { repository, ...draft, title: draft.title.trim(), sourceBranch: draft.sourceBranch.trim(), targetBranch: draft.targetBranch.trim() });
        if (id !== request.current) return;
        if (result?.status === 'rejected') { setNotice('Publishing was rejected. Your draft is preserved.'); return; }
        setCreating(false);
        setDraft({ title: '', body: '', sourceBranch, targetBranch, draft: true });
        await load();
        if (request.current !== id + 1) return;
        setNotice('Request created.');
        const number = result?.number || result?.iid;
        if (number) await open({ number });
      } catch (error) { if (id === request.current) setNotice(error.message); }
      finally { if (id === request.current) setBusy(false); }
    }}>
      <h3>New {connection.provider === 'github' ? 'pull request' : 'merge request'}</h3>
      <p>Commit and push the source branch first. Creating this request requires separate approval and does not push or merge code.</p>
      <label>Title<input required maxLength={248} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
      <label>Source branch<input required maxLength={200} value={draft.sourceBranch} onChange={event => setDraft({ ...draft, sourceBranch: event.target.value })} /></label>
      <label>Target branch<input required maxLength={200} value={draft.targetBranch} onChange={event => setDraft({ ...draft, targetBranch: event.target.value })} /></label>
      <label><input type="checkbox" checked={draft.draft} onChange={event => setDraft({ ...draft, draft: event.target.checked })} />Create as draft</label>
      <label>Description<textarea rows={5} value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>
      {notice && <p role="alert">{notice}</p>}
      <div className="workspace-dialog-actions"><button type="button" disabled={busy} onClick={() => setCreating(false)}>Cancel</button><button type="submit" disabled={busy || !draft.title.trim() || !draft.sourceBranch.trim() || !draft.targetBranch.trim() || draft.sourceBranch.trim() === draft.targetBranch.trim()}>{busy ? 'Awaiting approval…' : 'Request approval'}</button></div>
    </form></div>}
  </section>;
}
