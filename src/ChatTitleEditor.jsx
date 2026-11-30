import { useLayoutEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';

export function normalizedChatName(value) {
  const title = String(value).replace(/[\0\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('Enter a chat name.');
  if (title.length > 64) throw new Error('Use a chat name of 64 characters or fewer.');
  return title;
}

export default function ChatTitleEditor({ title, editing, onEdit, onCancel, onSave, onSelect, className = '', children, showPencil = false }) {
  const [draft, setDraft] = useState(title), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const input = useRef(null), trigger = useRef(null), savingRef = useRef(false), generation = useRef(0);
  useLayoutEffect(() => {
    generation.current += 1; savingRef.current = false;
    if (editing) { setDraft(title); setError(''); setSaving(false); input.current?.focus(); input.current?.select(); }
  }, [editing]);
  const cancel = () => { onCancel(); requestAnimationFrame(() => { if (!input.current) trigger.current?.focus(); }); };
  return <div className={`chat-title-control ${className}`}>
    {editing ? <div className="chat-title-edit">
      <input ref={input} aria-label="Chat name" value={draft} maxLength={64} readOnly={saving} aria-busy={saving} aria-invalid={Boolean(error)} onChange={event => setDraft(event.target.value)} onBlur={() => { if (!savingRef.current) onCancel(); }} onKeyDown={async event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || savingRef.current) return;
        event.preventDefault(); event.stopPropagation();
        const current = generation.current, field = event.currentTarget;
        try { const next = normalizedChatName(field.value); savingRef.current = true; setSaving(true); await onSave(next); if (generation.current === current) cancel(); }
        catch (failure) { if (generation.current === current) { savingRef.current = false; setError(failure.message); setSaving(false); requestAnimationFrame(() => { if (input.current === field && generation.current === current) field.focus(); }); } }
      }} />
      {error && <span role="alert" className="chat-title-error">{error}</span>}
    </div> : <>
      <button ref={trigger} type="button" className={onSelect ? 'workspace-chat-entry' : 'chat-title-button'} onClick={onSelect || onEdit} onDoubleClick={onEdit} title={title}>{children}<span>{title}</span></button>
      {showPencil && <button type="button" className="chat-title-pencil" onClick={onEdit} aria-label={`Rename chat ${title}`} title="Rename chat"><Pencil size={13} /></button>}
    </>}
  </div>;
}
