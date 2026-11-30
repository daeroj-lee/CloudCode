import { useEffect, useState } from 'react';
import { nativeRuntime as api, type NativeAuth, type NativeProvider } from './desktop/native-runtime';
export default function NativeAuthDialog({ provider, close }: { provider: NativeProvider; close: () => void }) {
  const label = ({ codex: 'Codex', antigravity: 'Google Antigravity', claude: 'Claude Code', grok: 'Grok Build' } as Partial<Record<NativeProvider['kind'], string>>)[provider.kind] ?? provider.name;
  const [state, setState] = useState<NativeAuth | null>(null), [code, setCode] = useState(''), [error, setError] = useState(''), [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    let alive = true, off: (() => void) | undefined;
    void (async () => {
      off = await api.listen(event => { if (alive && event.auth?.providerId === provider.id) { setState(event.auth); if (event.auth.status === 'success' && provider.kind !== 'claude' && provider.kind !== 'grok') close(); } });
      if (!alive) { off(); return; }
      const current = await api.authStart(provider.id);
      if (!alive && !['success', 'error', 'cancelled'].includes(current.status)) await api.authCancel(provider.id, current.sessionId);
      if (alive) { setState(current); if (current.status === 'success' && provider.kind !== 'claude' && provider.kind !== 'grok') close(); }
    })().catch(error => { if (alive) setError(String(error)); });
    return () => { alive = false; off?.(); };
  }, [provider.id, provider.kind, close]);
  const cancel = async () => { if (state && !['success', 'error', 'cancelled'].includes(state.status)) await api.authCancel(provider.id, state.sessionId); close(); };
  return <div className="consult-overlay" onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    void cancel().catch(error => setError(String(error)));
  }}><section className="workspace-dialog" role="dialog" aria-modal="true" aria-label={`Sign in to ${label}`}>
    <div className="workspace-dialog-header"><h3>Sign in to {label}</h3></div>
    <div className="workspace-dialog-fields"><p className="text-xs text-neutral-400">{provider.name} · Tokens stay with the official CLI. No terminal panel is opened.</p>
    <p role="status">{state?.message || 'Checking this connection…'}</p>
    {state?.status === 'starting' && (provider.kind === 'claude' || provider.kind === 'grok') && <p>Complete sign-in in the browser opened by the official CLI.</p>}
    {state?.url && <button className="cc-btn cc-btn-primary" disabled={state.status !== 'awaitingUser'} onClick={() => void api.authOpen(provider.id, state.sessionId).catch(error => setError(String(error)))}>Open verification page</button>}
    {state?.code && <p>Enter this device code on the official page: <strong className="font-mono select-text">{state.code}</strong></p>}
    {state?.needsCode && <form onSubmit={event => { event.preventDefault(); if (submitting) return; const value = code; setCode(''); setSubmitting(true); void api.authSubmit(provider.id, state.sessionId, value).then(() => setState({ ...state, status: 'verifying', needsCode: false, message: 'Verifying with the official CLI…' })).catch(error => setError(String(error))).finally(() => setSubmitting(false)); }}><label>Authorization code<input type="password" autoComplete="off" value={code} onChange={event => setCode(event.target.value)} /></label><button className="cc-btn cc-btn-primary" type="submit" disabled={!code.trim() || submitting}>Submit code</button></form>}
    {state && ['error', 'cancelled'].includes(state.status) && <button className="cc-btn cc-btn-primary" onClick={() => { setError(''); void api.authStart(provider.id).then(setState).catch(error => setError(String(error))); }}>Retry sign-in</button>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    </div><div className="workspace-dialog-actions"><button className="cc-btn cc-btn-secondary" type="button" autoFocus onClick={() => void cancel().catch(error => setError(String(error)))}>{state?.status === 'success' ? 'Done' : 'Cancel sign-in'}</button></div>
  </section></div>;
}
