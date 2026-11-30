import { useState } from 'react';

export default function IssueTaskSetup({ issue, binding, model, onCreate, onClose }) {
  const [baseBranch, setBaseBranch] = useState(binding.branch || 'main');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  return <div className="consult-overlay" role="presentation"><form className="workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="issue-task-title" onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError('');
    try { await onCreate(baseBranch); } catch (failure) { setError(failure.message); setBusy(false); }
  }}>
    <h2 id="issue-task-title">Work on issue #{issue.number}</h2>
    <p>{binding.repository} · {binding.profile || 'Default'}</p>
    <p>Model: {model?.provider}/{model?.model || 'Select a model first'}</p>
    <label>Local base branch<input required value={baseBranch} onChange={event => setBaseBranch(event.target.value)} maxLength={200} /></label>
    <p>A separate worktree will be proposed for approval. No commands start automatically.</p>
    {error && <p role="alert">{error}</p>}
    <div className="workspace-dialog-actions"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button disabled={busy || !model?.model} type="submit">{busy ? 'Preparing…' : 'Create task chat'}</button></div>
  </form></div>;
}
