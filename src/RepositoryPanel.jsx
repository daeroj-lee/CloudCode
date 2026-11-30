import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, GitBranch, GitCommit, Loader2, MessageSquare, RefreshCw, Search } from 'lucide-react';
import AccountRepositories from './AccountRepositories.jsx';
import PullRequests from './PullRequests.jsx';
import { connectionFromBinding } from '../server/forge-connection.mjs';

const desktop = globalThis.cloudCodeDesktop;
const statusLabel = file => `${file.index}${file.worktree} ${file.path}`;
export default function RepositoryPanel({ workspaceId, onWorkIssue, onClone, onConnections, initialView = 'changes' }) {
  const [repository, setRepository] = useState(null), [busy, setBusy] = useState(''), [notice, setNotice] = useState('');
  const [view, setView] = useState(initialView), [selectedFile, setSelectedFile] = useState(''), [patch, setPatch] = useState(null);
  useEffect(() => { setView(initialView); setSelectedIssue(null); setIssues([]); }, [initialView, workspaceId]);
  const [branches, setBranches] = useState([]), [branchDraft, setBranchDraft] = useState('');
  const [commitMessage, setCommitMessage] = useState(''), [issues, setIssues] = useState([]), [issueQuery, setIssueQuery] = useState(''), [selectedIssue, setSelectedIssue] = useState(null);
  const request = useRef(0);
  const refresh = async () => {
    const current = ++request.current; setBusy('refresh'); setNotice('');
    try {
      const value = await desktop?.inspectRepository?.(workspaceId);
      const branchValue = value?.isRepository ? await desktop.runRepositoryOperation(workspaceId, 'branches', {}) : { branches: [] };
      if (current === request.current) { setRepository(value); setBranches(branchValue.branches || []); }
    }
    catch (error) { if (current === request.current) { setRepository(null); setNotice(error.message); } } finally { if (current === request.current) setBusy(''); }
  };
  useEffect(() => { void refresh(); }, [workspaceId]);
  const operate = async (action, args = {}) => {
    setBusy(action); setNotice('');
    try { const value = await desktop.runRepositoryOperation(workspaceId, action, args); if (value?.status === 'rejected') setNotice('Operation rejected.'); else { setNotice('Repository updated.'); await refresh(); } return value; }
    catch (error) { setNotice(error.message); return null; } finally { setBusy(''); }
  };
  const showDiff = async file => {
    setSelectedFile(file.path); setBusy('diff');
    try { setPatch(await desktop.runRepositoryOperation(workspaceId, 'diff', { file_path: file.path, line_start: 1, line_end: 300 })); }
    catch (error) { setNotice(error.message); } finally { setBusy(''); }
  };
  const connection = connectionFromBinding(repository?.binding);
  const loadIssues = async () => {
    if (!connection || !repository.binding.repository) return;
    const current = ++request.current; setBusy('issues'); setNotice('');
    try { const value = await desktop.listForgeIssues(connection, repository.binding.repository, { state: 'all', limit: 100 }); if (current === request.current) setIssues(value); }
    catch (error) { if (current === request.current) setNotice(error.message); } finally { if (current === request.current) setBusy(''); }
  };
  useEffect(() => { if (view === 'issues') { setSelectedIssue(null); setIssues([]); void loadIssues(); } return () => { request.current++; }; }, [view, repository?.binding?.repository, connection?.provider, connection?.host, connection?.profile]);
  const visibleIssues = useMemo(() => issues.filter(issue => `${issue.number} ${issue.title} ${issue.labels.join(' ')} ${issue.author || ''} ${(issue.assignees || []).join(' ')} ${issue.milestone || ''}`.toLowerCase().includes(issueQuery.toLowerCase())), [issues, issueQuery]);
  const openIssue = async issue => {
    const current = ++request.current; setBusy('issue');
    try { const value = await desktop.getForgeIssue(connection, repository.binding.repository, issue.number); if (current === request.current) setSelectedIssue(value); }
    catch (error) { if (current === request.current) setNotice(error.message); } finally { if (current === request.current) setBusy(''); }
  };
  const moveIssue = async (number, state) => {
    const previous = issues;
    setIssues(items => items.map(item => item.number === number ? { ...item, state } : item));
    try {
      const result = await desktop.mutateForge(connection, 'update-issue', { repository: repository.binding.repository, number, state });
      if (result?.status === 'rejected') throw new Error('Issue update was rejected.');
      await loadIssues();
    } catch (error) {
      setIssues(previous); setNotice(error.message);
      await loadIssues();
    }
  };
  if (view === 'accounts' || (!repository?.isRepository && initialView === 'issues')) return <div className="h-full overflow-auto">{repository?.isRepository && <button onClick={() => setView('issues')}>Back to workspace repository</button>}<AccountRepositories onClone={onClone} onConnections={onConnections} onWorkIssue={onWorkIssue} binding={repository?.binding} /></div>;
  if (!repository?.isRepository) return <div className="repository-empty"><GitBranch /><h3>Connect a Git repository</h3><p>{notice || 'Open a folder containing a repository, or use Clone repository from the workspace menu.'}</p><button onClick={() => void refresh()}>Check folder</button></div>;
  return <div className="repository-panel"><button onClick={() => setView('accounts')}>Account repositories</button>
    <header><div><strong>{repository.binding?.repository || 'Local repository'}</strong><label className="repository-branch"><GitBranch /><select aria-label="Current branch" value={repository.branch || ''} onChange={event => void operate('checkout', { branch: event.target.value })}>{branches.map(branch => <option key={branch} value={branch}>{branch}</option>)}</select></label><span><ArrowUp />{repository.ahead} <ArrowDown />{repository.behind}</span></div><div><button className={view === 'changes' ? 'active' : ''} onClick={() => setView('changes')}>Changes</button><button className={view === 'issues' ? 'active' : ''} disabled={!connection} onClick={() => setView('issues')}>Issues</button><button disabled={!connection} className={view === 'requests' ? 'active' : ''} onClick={() => setView('requests')}>{connection?.provider === 'gitlab' ? 'Merge Requests' : 'Pull Requests'}</button><button onClick={() => void (view === 'issues' ? loadIssues() : refresh())} aria-label="Refresh"><RefreshCw className={busy ? 'spin' : ''} /></button></div></header>
    {notice && <p className="repository-notice"><AlertTriangle />{notice}</p>}
    {view === 'changes' ? <div className="repository-source-grid">
      <aside><h4>{repository.files.length} change(s)</h4>{repository.files.map(file => <div key={file.path} className={selectedFile === file.path ? 'active' : ''}><button onClick={() => void showDiff(file)}><span>{statusLabel(file)}</span></button><button title={file.index === ' ' || file.index === '?' ? 'Stage' : 'Unstage'} onClick={() => void operate(file.index === ' ' || file.index === '?' ? 'stage' : 'unstage', { file_path: file.path })}>{file.index === ' ' || file.index === '?' ? '+' : '−'}</button></div>)}{!repository.files.length && <p>Working tree clean.</p>}</aside>
      <main>{patch ? <><div className="diff-heading"><strong>{patch.file_path}</strong><span>Lines {patch.line_start}–{patch.line_end} of {patch.totalLines}</span></div><pre>{patch.content || 'No text diff.'}</pre>{patch.nextLine && <button onClick={async () => setPatch(await desktop.runRepositoryOperation(workspaceId, 'diff', { file_path: patch.file_path, line_start: patch.nextLine, line_end: patch.nextLine + 299, snapshot: patch.snapshot }))}>Load next page</button>}{patch.warning && <p>{patch.warning}</p>}</> : <div className="repository-placeholder">Select a changed file to review its patch.</div>}</main>
      <footer><input value={branchDraft} onChange={event => setBranchDraft(event.target.value)} placeholder="New branch" maxLength={200} /><button disabled={!branchDraft.trim() || busy} onClick={async () => { if (await operate('create-branch', { branch: branchDraft })) setBranchDraft(''); }}><GitBranch />Create</button><input value={commitMessage} onChange={event => setCommitMessage(event.target.value)} placeholder="Commit message" maxLength={4000} /><button disabled={!commitMessage.trim() || busy} onClick={async () => { if (await operate('commit', { message: commitMessage })) setCommitMessage(''); }}><GitCommit />Commit</button><button disabled={busy} onClick={() => void operate('fetch')}><RefreshCw />Fetch</button><button disabled={busy} onClick={() => void operate('pull')}><ArrowDown />Pull</button><button disabled={busy} onClick={() => void operate('push')}><ArrowUp />Push</button></footer>
    </div> : view === 'requests' ? <PullRequests key={`${workspaceId}:${connection.profile}`} connection={connection} repository={repository.binding.repository} sourceBranch={repository.branch} targetBranch={repository.binding.defaultBranch || ''} allowCreate /> : <div className="issues-layout" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <section style={{ display: selectedIssue ? 'none' : undefined }}><label><Search /><input value={issueQuery} onChange={event => setIssueQuery(event.target.value)} placeholder="Search title, label, author, or assignee" /></label><div className="issue-board">{['open', 'closed'].map(state => <div key={state} className={`issue-column ${state}`} onDragOver={event => event.preventDefault()} onDrop={event => { const number = Number(event.dataTransfer.getData('text/issue-number')); if (number) void moveIssue(number, state); }}><h4>{state === 'open' ? 'Open' : 'Closed'} <span>{visibleIssues.filter(issue => issue.state === state).length}</span></h4>{visibleIssues.filter(issue => issue.state === state).map(issue => <button key={issue.id} draggable onDragStart={event => event.dataTransfer.setData('text/issue-number', String(issue.number))} onClick={() => void openIssue(issue)}><strong>#{issue.number} {issue.title}</strong><small>{issue.labels.join(' · ') || 'No labels'} · {issue.author || 'Unknown author'}</small></button>)}<p>Drop here to request approval and update.</p></div>)}</div></section>
      <aside style={{ display: selectedIssue ? undefined : 'none' }}>{selectedIssue ? <><button onClick={() => { request.current++; setBusy(''); setSelectedIssue(null); }}>Back to issues</button><h3>#{selectedIssue.number} {selectedIssue.title}</h3><p className="issue-body">{selectedIssue.body || 'No description.'}</p><button onClick={() => onWorkIssue?.(selectedIssue, repository.binding)}><MessageSquare />Work on this issue</button><h4>Comments</h4>{selectedIssue.comments.map(comment => <article key={comment.id}><strong>{comment.author}</strong><p>{comment.body}</p></article>)}</> : <div className="repository-placeholder">Select an issue to view details.</div>}</aside>
    </div>}
    {busy && <span className="repository-busy"><Loader2 />Working…</span>}
  </div>;
}
