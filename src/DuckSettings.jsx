import { useEffect, useState } from 'react';
const desktop = globalThis.cloudCodeDesktop;
export default function DuckSettings({ onSaved }) {
  const [settings, setSettings] = useState(() => desktop?.duckSettings?.() || { enabled: false, alwaysOnTop: true, scale: 1 });
  const [error, setError] = useState('');
  useEffect(() => desktop?.onDuckSettings?.(setSettings), []);
  const save = next => {
    try {
      if (!desktop?.saveDuckSettings) throw new Error('The floating companion requires the Windows desktop app.');
      setSettings(desktop.saveDuckSettings(next)); setError(''); onSaved?.('Desktop companion settings saved.');
    } catch (reason) { setError(reason.message); }
  };
  return <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5 space-y-4">
    <h4 className="font-medium text-white">Floating desktop companion</h4>
    <p className="text-xs text-neutral-400">A draggable character with chat connected to your active workspace and selected model.</p>
    <label className="flex items-center gap-2 text-xs"><input type="checkbox" aria-label="Enable desktop companion" checked={settings.enabled} onChange={event => save({ ...settings, enabled: event.target.checked })} />Show desktop companion</label>
    <label className="grid gap-2 text-xs">Character<select aria-label="Companion character" value={settings.character || 'duck'} onChange={event => save({ ...settings, character: event.target.value })} className="rounded-lg border border-white/10 bg-neutral-950 p-2">
      <option value="duck">Duck</option><option value="orange-cat">Eleceed orange cat</option>
    </select></label>
    <label className="flex items-center gap-2 text-xs"><input type="checkbox" aria-label="Companion always on top" checked={settings.alwaysOnTop} onChange={event => save({ ...settings, alwaysOnTop: event.target.checked })} />Always on top</label>
    <label className="grid gap-2 text-xs">Character size<select aria-label="Companion character size" value={settings.scale} onChange={event => save({ ...settings, scale: Number(event.target.value) })} className="rounded-lg border border-white/10 bg-neutral-950 p-2">
      <option value={0.8}>Small</option><option value={1}>Medium</option><option value={1.2}>Large</option>
    </select></label>
    <button className="rounded-lg border border-white/10 px-3 py-1.5 text-xs" onClick={() => save({ ...settings, position: null })}>Reset position</button>
    <p className="text-xs text-neutral-500">Click to chat, drag to move, and right-click for options. Actions use the main chat’s approval settings; approval cards stay in CloudCode.</p>
    {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
  </div>;
}
