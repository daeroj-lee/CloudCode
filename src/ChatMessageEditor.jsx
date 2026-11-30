import { useState } from 'react';

export default function ChatMessageEditor({ content, working, disabled, onSave, onCancel }) {
  const [draft, setDraft] = useState(content), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  return <form className="chat-message-edit" onSubmit={async event => {
    event.preventDefault(); if (saving || disabled) return;
    if (!draft.trim()) { setError('Enter a message.'); return; }
    setSaving(true); setError('');
    try { await onSave(draft); } catch (failure) { setError(failure.message); setSaving(false); }
  }}>
    <textarea aria-label="Edit sent message" autoFocus rows={4} value={draft} disabled={saving} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && !saving) { event.preventDefault(); onCancel(); } }} />
    <p>{working ? 'Applies a correction to the active task at its next safe boundary.' : 'Replaces this message and all later conversation, then generates a revised answer.'} Completed file edits and commands are not undone.</p>
    {error && <p role="alert">{error}</p>}
    <div><button type="button" disabled={saving} onClick={onCancel}>Cancel</button><button type="submit" disabled={saving || disabled || !draft.trim()}>{saving ? 'Updating…' : working ? 'Update direction' : 'Update and resend'}</button></div>
  </form>;
}
