import { useEffect, useRef } from 'react';

export type ForgeReview = { id: string; summary: string; expiresInMs: number };

export default function ForgeReviewDialog({ kind, review, busy, approve, dismiss }: { kind: 'expert' | 'publish'; review: ForgeReview; busy: boolean; approve: () => void; dismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ busy, dismiss });
  callbacks.current = { busy, dismiss };
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    cancel.current?.focus();
    const expiry = window.setTimeout(() => { if (!callbacks.current.busy) callbacks.current.dismiss(); }, review.expiresInMs);
    return () => { window.clearTimeout(expiry); dialog.close(); };
  }, [review.id, review.expiresInMs]);

  const title = kind === 'expert' ? 'Review Expert request' : 'Review publication';
  return <dialog ref={ref} aria-label={title} className="workspace-dialog cc-native-settings p-4 backdrop:bg-black/70"
    onCancel={event => { event.preventDefault(); if (!busy) dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget && !busy) dismiss(); }}>
    <section onClick={event => event.stopPropagation()}>
      <h3>{title}</h3>
      <p className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words my-3">{review.summary}</p>
      <div className="flex gap-2">
        <button ref={cancel} type="button" className="cc-btn cc-btn-secondary" disabled={busy} onClick={dismiss}>Cancel</button>
        <button type="button" className="cc-btn cc-btn-primary" disabled={busy} onClick={approve}>{kind === 'expert' ? 'Send to Expert' : 'Publish on Git provider'}</button>
      </div>
    </section>
  </dialog>;
}
