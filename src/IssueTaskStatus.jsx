import { useEffect, useState } from 'react';

export default function IssueTaskStatus({ workspaceId, chatId }) {
  const [task, setTask] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const api = globalThis.cloudCodeDesktop;
    api?.listIssueTasks?.(workspaceId).then(tasks => { if (active) setTask(tasks.find(item => item.chatId === chatId) || null); }).catch(failure => { if (active) setError(failure.message); });
    const remove = api?.onIssueTaskState?.(value => { if (active && value.workspaceId === workspaceId && value.chatId === chatId) setTask(value); });
    return () => { active = false; remove?.(); };
  }, [workspaceId, chatId]);
  if (!task) return error ? <p role="alert">{error}</p> : null;
  const operate = async operation => {
    setBusy(true); setError('');
    try { setTask(await globalThis.cloudCodeDesktop[operation](workspaceId, task.id)); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  };
  return <section className="mx-2 my-2 rounded-lg border border-white/5 bg-neutral-900/50 p-3 text-xs" aria-label="Issue task status">
    <strong>Issue #{task.issue.number} · {task.state}</strong>
    <p className="break-all font-mono text-neutral-400">{task.branch}<br />{task.worktree}</p>
    <p>{task.error || task.summary}</p>
    {error && <p role="alert" className="text-red-400">{error}</p>}
    <div className="mt-2 flex gap-2">
      {task.state === 'Preparing' && <button disabled={busy} onClick={() => void operate('provisionIssueTask')}>Review worktree setup</button>}
      {['Failed', 'Ready for review'].includes(task.state) && <button disabled={busy} onClick={() => void operate('resumeIssueTask')}>Review and resume</button>}
      {!['Cancelled', 'Published'].includes(task.state) && <button onClick={() => void operate('cancelIssueTask')}>Cancel task</button>}
    </div>
  </section>;
}
