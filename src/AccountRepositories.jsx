import VirtualRows from './VirtualRows.jsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import PullRequests from './PullRequests.jsx';
import { appStorage } from './storage.js';
const savedProfile = key => { try { return appStorage.getItem(key) || 'Default'; } catch { return 'Default'; } };

export default function AccountRepositories({ onClone, onConnections, onWorkIssue, binding }) {
  const [host, setHost] = useState('github.com');
  const [provider, setProvider] = useState('github');
  const profileKey = `cloudcode-repo-profile-${provider}-${host}`;
  const [profile, setProfile] = useState(() => savedProfile('cloudcode-repo-profile-github-github.com'));
  const [profiles, setProfiles] = useState(['Default']);
  useEffect(() => {
    let active = true; request.current++;
    setProfile(savedProfile(profileKey));
    globalThis.cloudCodeDesktop?.listGitProfiles?.({ provider, host }).then(value => { if (active) setProfiles([...new Set(['Default', ...(provider === 'github' ? ['Personal', 'Work'] : []), ...value])]); }).catch(error => { if (active) setNotice(error.message); });
    return () => { active = false; };
  }, [provider, host]);
  const [repositories, setRepositories] = useState([]);
  const [issues, setIssues] = useState([]);
  const [selected, setSelected] = useState('');
  const [selectedTab, setSelectedTab] = useState('issues');
  const [query, setQuery] = useState('');
  const [nextPage, setNextPage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [account, setAccount] = useState(''), [detail, setDetail] = useState(null);
  const request = useRef(0), panel = useRef(null), repositoryScroll = useRef(0), list = useRef(null), listScroll = useRef(0);
  const rememberScroll = () => { if (!selected) { repositoryScroll.current = panel.current?.scrollTop || 0; listScroll.current = list.current?.scrollTop || 0; } };
  useLayoutEffect(() => {
    if (!panel.current) return;
    panel.current.scrollTop = selected ? 0 : repositoryScroll.current;
    if (!selected && list.current) { list.current.scrollTop = listScroll.current; list.current.dispatchEvent(new Event('scroll')); }
  }, [selected]);
  const back = () => { request.current++; setBusy(false); setSelected(''); setDetail(null); setNotice(''); };
  const isWorkspaceRepository = binding?.repository === selected && binding?.hostname === host && (binding?.profile || 'Default') === profile && binding?.provider === provider;
  useEffect(() => () => { request.current++; }, []);
  const load = async (page = 1, searchAll = false) => {
    const id = ++request.current; setBusy(true); setNotice('');
    try {
      const status = await globalThis.cloudCodeDesktop.gitConnectionStatus({ provider, host, profile });
      if (id !== request.current) return;
      setAccount(status.account || '');
      const value = await globalThis.cloudCodeDesktop.listForgeRepositories({ provider, host, profile }, page);
      if (searchAll) {
        let pages = 1;
        while (value.nextPage && pages < 100) {
          if (id !== request.current) return;
          const next = await globalThis.cloudCodeDesktop.listForgeRepositories({ provider, host, profile }, value.nextPage);
          value.repositories.push(...next.repositories); value.nextPage = next.nextPage; pages++;
        }
      }
      if (id !== request.current) return;
      setRepositories(current => page === 1 ? value.repositories : [...current, ...value.repositories]);
      setDetail(null); setNextPage(value.nextPage); setSelected(''); setIssues([]);
      if (!value.repositories.length && page === 1) setNotice(`No repositories visible to ${profile}. Check this profileâ€™s repository grants and company SSO authorization in Git Connections.`);
    } catch (error) { if (id === request.current) setNotice(error.message); }
    finally { if (id === request.current) setBusy(false); }
  };
  useEffect(() => { setAccount(''); setDetail(null); void load(); return () => { request.current++; }; }, [provider, host, profile]);
  const openIssues = async repository => {
    rememberScroll(); const id = ++request.current; setBusy(true); setNotice(''); setSelected(repository.name); setSelectedTab('issues'); setIssues([]); setDetail(null);
    try { const value = await globalThis.cloudCodeDesktop.listForgeIssues({ provider, host, profile }, repository.name, { state: 'all', limit: 100 }); if (id === request.current) setIssues(value); }
    catch (error) { if (id === request.current) setNotice(error.message); }
    finally { if (id === request.current) setBusy(false); }
  };
  const openIssue = async issue => {
    const id = ++request.current; setBusy(true); setNotice('');
    try { const value = await globalThis.cloudCodeDesktop.getForgeIssue({ provider, host, profile }, selected, issue.number); if (id === request.current) setDetail(value); }
    catch (error) { if (id === request.current) setNotice(error.message); }
    finally { if (id === request.current) setBusy(false); }
  };
  return <div ref={panel} className="repository-panel" style={{ height: '100%', overflow: 'auto', padding: 20 }}>
    {!selected && <><h3>Account repositories</h3>
    <p>Load repositories accessible to your connected account. Clone one into a workspace to edit code with AI.</p>
    <div className="flex flex-wrap gap-2 my-3">
      <select aria-label="Repository provider" value={provider} onChange={event => { request.current++; setBusy(false); setProvider(event.target.value); setHost(event.target.value === 'github' ? 'github.com' : 'gitlab.com'); setRepositories([]); setIssues([]); setSelected(''); setNextPage(null); }}><option value="github">GitHub</option><option value="gitlab">GitLab</option></select>
      <input aria-label="Git hostname" value={host} onChange={event => { request.current++; setBusy(false); setHost(event.target.value); setRepositories([]); setIssues([]); setSelected(''); setNextPage(null); }} />
      <select aria-label="Connection profile" value={profile} onChange={event => { request.current++; setBusy(false); try { appStorage.setItem(profileKey, event.target.value); } catch { setNotice('Profile selected for this session; its preference could not be saved.'); } setProfile(event.target.value); setRepositories([]); setIssues([]); setSelected(''); setNextPage(null); }}>{profiles.map(name => <option key={name}>{name}</option>)}</select>
      <button onClick={() => onConnections?.({ provider, host, profile })}>Git Connections</button>
      <button disabled={busy} onClick={() => void load()}>Load repositories</button>
      <input aria-label="Search repositories" placeholder="Search by repository or owner" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !busy) void load(1, true); }} />
      <button disabled={busy} onClick={() => void load(1, true)}>Search repositories</button>
      {query && <button onClick={() => setQuery('')}>Clear search</button>}
    </div>
    </>}
    {selected && <header className="mb-4 flex flex-wrap items-center gap-2 border-b border-white/5 pb-3"><button onClick={back}>Back to repositories</button><strong className="flex-1">{selected}</strong><span className="text-xs text-neutral-400">{profile} · {host}</span><button aria-pressed={selectedTab === 'issues'} onClick={() => void openIssues({ name: selected })}>Issues</button><button aria-pressed={selectedTab === 'requests'} onClick={() => { request.current++; setBusy(false); setSelectedTab('requests'); setDetail(null); setNotice(''); }}>{provider === 'github' ? 'Pull Requests' : 'Merge Requests'}</button><button onClick={() => onConnections?.({ provider, host, profile })}>Git Connections</button></header>}
    {notice && <p role="alert">{notice}</p>}
    {!selected && account && <p role="status">Account: {account} Â· Profile: {profile} Â· {host}</p>}
    {busy && <p role="status">Loadingâ€¦</p>}
    {!selected && query && !busy && <p role="status">{repositories.filter(repo => repo.name.toLowerCase().includes(query.trim().toLowerCase())).length} matching repositories in {repositories.length} loaded{nextPage ? ' Â· More repositories available; use Search repositories to search further.' : ''}</p>}
    <div style={{ display: selected ? 'none' : undefined }}><div ref={list} data-repository-list style={{ maxHeight: 480, overflowY: 'auto' }}><VirtualRows scrollRef={list} height={480} items={repositories.filter(repo => repo.name.toLowerCase().includes(query.trim().toLowerCase()))} getKey={repo => repo.id} estimate={60} render={repo => <div key={repo.id} className="flex items-center gap-3 border-b border-white/5 py-3"><button className="flex-1 text-left" disabled={busy} onClick={() => void openIssues(repo)}><strong>{repo.name}{repo.private ? ' Â· Private' : ''}</strong></button><button disabled={busy} onClick={() => void openIssues(repo)}>Issues</button><button disabled={busy} onClick={() => { rememberScroll(); request.current++; setBusy(false); setSelected(repo.name); setSelectedTab('requests'); setDetail(null); setNotice(''); }}>{provider === 'github' ? 'Pull Requests' : 'Merge Requests'}</button><button onClick={() => onClone?.({ ...repo, host, provider, profile })}>Clone and edit</button></div>} /></div>
    {nextPage && <button disabled={busy} onClick={() => void load(nextPage)}>Load more repositories</button>}
    </div>
    {selected && selectedTab === 'requests' && <PullRequests key={`${provider}:${host}:${profile}:${selected}`} connection={{ provider, host, profile }} repository={selected} allowCreate sourceBranch={isWorkspaceRepository ? binding.branch || '' : ''} targetBranch={isWorkspaceRepository ? binding.defaultBranch || repositories.find(repo => repo.name === selected)?.branch || '' : ''} />}
    {selected && selectedTab === 'issues' && !detail && <section><h3>{selected} Â· Issues</h3>{!busy && !issues.length && <p>No visible issues.</p>}{issues.map(issue => <article key={issue.id} className="border-b border-white/5 py-3"><button disabled={busy} onClick={() => void openIssue(issue)}>#{issue.number} {issue.title} Â· {issue.state}</button></article>)}</section>}
    {detail && selectedTab === 'issues' && <aside className="rounded-xl border border-white/5 bg-neutral-900/50 p-4"><button onClick={() => { request.current++; setBusy(false); setDetail(null); setNotice(''); }}>Back to issues</button><h3>#{detail.number} {detail.title}</h3><p className="whitespace-pre-wrap">{detail.body}</p><button disabled={busy} onClick={() => isWorkspaceRepository ? onWorkIssue?.(detail, binding) : onClone?.({ ...repositories.find(repo => repo.name === selected), host, provider, profile, issue: detail })}>{isWorkspaceRepository ? 'Work on this issue' : 'Clone repository and work on this issue'}</button><h4>Comments</h4>{detail.comments?.map(comment => <article key={comment.id}><strong>{comment.author}</strong><p className="whitespace-pre-wrap">{comment.body}</p></article>)}</aside>}
  </div>;
}
