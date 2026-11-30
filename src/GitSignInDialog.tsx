import { useEffect, useRef, useState } from 'react';

export type GitSignInState = {
  provider: 'github' | 'gitlab'; host: string; profile: string; sessionId?: string;
  code?: string; url?: string; state: 'starting' | 'waiting' | 'success' | 'error'; message?: string;
};

export default function GitSignInDialog({ value, onCancel, onOpen, onClose }: {
  value: GitSignInState; onCancel: () => void; onOpen: () => Promise<void>; onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const pending = value.state === 'starting' || value.state === 'waiting';
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => previous?.focus();
  }, []);
  return <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-4" onMouseDown={event => event.stopPropagation()}>
    <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="git-sign-in-title" className="cc-dialog w-full max-w-md rounded-xl p-5 text-sm" onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); if (pending) onCancel(); else onClose(); }
      if (event.key === 'Tab') {
        const buttons = panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
        if (!buttons?.length) return;
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) { event.preventDefault(); first.focus(); }
      }
    }}>
      <h2 id="git-sign-in-title" className="font-semibold text-white">Sign in to {value.provider === 'github' ? 'GitHub' : 'GitLab'}</h2>
      <p className="mt-1 text-xs text-neutral-400">{value.profile} · {value.host}</p>
      {pending && <>
        <p className="mt-4 text-xs text-neutral-400">Choose the intended account in your browser. For company repositories, complete your organization’s SSO if prompted.</p>
        {value.code && <div className="mt-4 flex items-center justify-between rounded-lg border border-white/5 bg-neutral-900/50 p-3"><code className="font-mono text-xl tracking-widest text-white">{value.code}</code><button type="button" className="text-xs text-blue-400" onClick={() => void navigator.clipboard.writeText(value.code!).then(() => setCopied(true)).catch(() => setError('Could not copy. Select the code manually.'))}>{copied ? 'Copied' : 'Copy code'}</button></div>}
        {value.url && <><p className="mt-3 break-all font-mono text-xs text-neutral-400">{value.url}</p><button type="button" className="cc-btn cc-btn-primary mt-3 w-full" onClick={() => void onOpen().catch(() => setError('Could not open the browser. Open the displayed address manually.'))}>Open browser</button></>}
        <p className="mt-4 text-xs text-neutral-400" role="status">{value.state === 'starting' ? 'Preparing secure sign-in…' : 'Waiting for browser authorization…'}</p>
      </>}
      {!pending && <p className={`mt-4 text-xs ${value.state === 'success' ? 'text-emerald-400' : 'text-red-400'}`} role="status">{value.message}</p>}
      {error && <p role="alert" className="mt-3 text-xs text-red-400">{error}</p>}
      <button type="button" className="cc-btn cc-btn-secondary mt-4 w-full" onClick={pending ? onCancel : onClose}>{pending ? 'Cancel sign-in' : 'Close'}</button>
    </div>
  </div>;
}
