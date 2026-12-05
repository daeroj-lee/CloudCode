import { useEffect, useState } from 'react';
import { nativeRuntime as api, type NativeProvider, type NativeRouteConfig } from './desktop/native-runtime';

const localConnection = (profile: NativeProvider) => {
  try {
    const host = new URL(profile.baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host === '::1' || /^(fc|fd)[0-9a-f]{2}:/.test(host)) return true;
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts;
    return a === 127 || a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 100 && b >= 64 && b <= 127;
  } catch { return false; }
};

export default function NativeAutoroute({ profiles, changed }: { profiles: NativeProvider[]; changed: () => void }) {
  const [config, setConfig] = useState<NativeRouteConfig>({ providerIds: [], localOnly: false, expertProviderIds: [], maxEscalationsPerTask: 3, confirmBeforeEscalation: true });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => { let alive = true; void api.autoroute().then(value => { if (alive) setConfig(value); }).catch(error => { if (alive) setNotice(String(error)); }); return () => { alive = false; }; }, []);
  const eligible = profiles.filter(item => item.kind !== 'autoroute' && item.model && !item.model.startsWith('auto/'));
  const move = (slot: 'providerIds' | 'expertProviderIds', index: number, offset: number) => {
    const ids = [...config[slot]];
    [ids[index], ids[index + offset]] = [ids[index + offset], ids[index]];
    setConfig({ ...config, [slot]: ids });
  };
  return <section aria-label="Autoroute connections" className="mt-3 space-y-2 border-t border-white/10 pt-3">
    <h2>Unity Agent</h2>
    <p>Local Workers handle the task. In Act Mode, an Expert can help after repeated failures. To request an Expert directly, put <code>/expert</code> on the first line of your prompt.</p>
    <fieldset className="space-y-2">
      <legend>First-responder agent</legend>
      <label className="block"><input type="checkbox" disabled={busy} checked={config.firstResponderEnabled ?? false} onChange={event => setConfig({ ...config, firstResponderEnabled: event.target.checked })} /> Automatically choose one model or Unity</label>
      <label className="block">Local first responder <select disabled={busy} value={config.firstResponderId ?? ''} onChange={event => setConfig({ ...config, firstResponderId: event.target.value || null })}>
        <option value="">Choose a saved local model</option>
        {eligible.filter(localConnection).map(item => <option key={item.id} value={item.id}>{item.name} · {item.model}</option>)}
      </select></label>
      <p>When Unity is selected, this local agent chooses itself, a local Worker, or Unity. Specific-model selections bypass it. Off uses Unity directly. Expert sharing still requires approval; offline stays local.</p>
    </fieldset>
    <h3>Worker models</h3>
    <p>Select saved connections with local server addresses for Workers. Each model must pass a tool check before receiving your task. Failed requests switch to the next eligible Worker.</p>
    {eligible.map(item => <label className="block" key={item.id}><input type="checkbox" disabled={busy || config.expertProviderIds.includes(item.id)} checked={config.providerIds.includes(item.id)} onChange={event => setConfig({ ...config, providerIds: event.target.checked ? [...config.providerIds, item.id] : config.providerIds.filter(id => id !== item.id) })} /> {item.name} · {item.model}</label>)}
    {!eligible.length && <p>Add a saved provider with a concrete model first.</p>}
    <ol className="space-y-2">{config.providerIds.map((id, index) => <li key={id} className="flex flex-wrap items-center gap-2"><span className="min-w-36 flex-1">{index + 1}. {profiles.find(item => item.id === id)?.name || 'Missing connection — remove it'}</span><button className="cc-btn cc-btn-secondary" disabled={busy || index === 0} onClick={() => move('providerIds', index, -1)}>Move up</button><button className="cc-btn cc-btn-secondary" disabled={busy || index === config.providerIds.length - 1} onClick={() => move('providerIds', index, 1)}>Move down</button><button className="cc-btn cc-btn-danger" disabled={busy} onClick={() => setConfig({ ...config, providerIds: config.providerIds.filter(value => value !== id) })}>Remove</button></li>)}</ol>
    <h3>Expert models</h3>
    {eligible.map(item => <label className="block" key={item.id}><input type="checkbox" disabled={busy || config.providerIds.includes(item.id)} checked={config.expertProviderIds.includes(item.id)} onChange={event => setConfig({ ...config, expertProviderIds: event.target.checked ? [...config.expertProviderIds, item.id] : config.expertProviderIds.filter(id => id !== item.id) })} /> {item.name} · {item.model}</label>)}
    <ol className="space-y-2">{config.expertProviderIds.map((id, index) => <li key={id} className="flex flex-wrap items-center gap-2"><span className="min-w-36 flex-1">{index + 1}. {profiles.find(item => item.id === id)?.name || 'Missing connection'}</span><button className="cc-btn cc-btn-secondary" disabled={busy || index === 0} onClick={() => move('expertProviderIds', index, -1)}>Move up</button><button className="cc-btn cc-btn-secondary" disabled={busy || index === config.expertProviderIds.length - 1} onClick={() => move('expertProviderIds', index, 1)}>Move down</button><button className="cc-btn cc-btn-danger" disabled={busy} onClick={() => setConfig({ ...config, expertProviderIds: config.expertProviderIds.filter(value => value !== id) })}>Remove</button></li>)}</ol>
    <label className="block">Max Expert escalations per task <select disabled={busy} value={config.maxEscalationsPerTask} onChange={event => setConfig({ ...config, maxEscalationsPerTask: Number(event.target.value) })}>{[0, 1, 2, 3, 4, 5].map(value => <option key={value}>{value}</option>)}</select></label>
    <label className="block"><input type="checkbox" checked={config.confirmBeforeEscalation} disabled={busy} onChange={event => setConfig({ ...config, confirmBeforeEscalation: event.target.checked })} /> Ask before escalating to an Expert</label>
    <label className="block"><input type="checkbox" checked={config.localOnly} disabled={busy} onChange={event => setConfig({ ...config, localOnly: event.target.checked })} />Local servers only (excludes cloud APIs and subscription CLIs)</label>
    <button className="cc-btn cc-btn-primary" disabled={busy} onClick={() => { setBusy(true); setNotice(''); void api.autoroute(config).then(value => { setConfig(value); changed(); setNotice('Connections saved. Run Check agent tools before sending a task.'); }).catch(error => setNotice(String(error))).finally(() => setBusy(false)); }}>Save routing settings</button>
    <p>Requests start on demand. HTTP connections close when finished; capability checks expire after five idle minutes. Shared Ollama servers receive a two-minute model keep-alive and are never stopped. Model text appears after a successful response so failed partial output is discarded.</p>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
