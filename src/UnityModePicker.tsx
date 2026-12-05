import { useState, useSyncExternalStore } from 'react';
import type { NativeProvider } from './desktop/native-runtime';

const preference = 'cloudcode-ai-mode';
const changed = 'cloudcode-ai-mode-changed';
const storage = () => (globalThis as typeof globalThis & { cloudCodeStorage?: {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => Promise<void>;
} }).cloudCodeStorage;

export type AiMode = 'specific' | 'unity' | 'offline';
export type ModeChoice = AiMode | 'default';
const routes: Record<'unity' | 'offline', NativeProvider> = {
  unity: { id: 'c10dc0de-0000-4000-8000-000000000001', name: 'Unity', model: 'auto/coding', kind: 'autoroute', baseUrl: '' },
  offline: { id: 'c10dc0de-0000-4000-8000-000000000002', name: 'Unity Offline', model: 'auto/offline', kind: 'autoroute', baseUrl: '' },
};

const readDefault = (): AiMode => {
  const value = storage()?.getItem(preference);
  return value === 'unity' || value === 'offline' ? value : 'specific';
};
const subscribe = (update: () => void) => {
  window.addEventListener(changed, update);
  return () => window.removeEventListener(changed, update);
};
export const useAiModeDefault = () => useSyncExternalStore(subscribe, readDefault);
export const unityRoute = (mode: AiMode) => mode === 'specific' ? undefined : routes[mode];
export const modeForProvider = (id: string): AiMode => id === routes.unity.id ? 'unity' : id === routes.offline.id ? 'offline' : 'specific';
export const isUnityProvider = (id: string) => modeForProvider(id) !== 'specific';

export default function UnityModePicker({ value, change, disabled }: { value: ModeChoice; change: (mode: ModeChoice) => void; disabled?: boolean }) {
  const appDefault = useAiModeDefault();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const target = storage();
  const save = async (mode: AiMode) => {
    if (!target) return;
    setSaving(true);
    setError('');
    try { await target.setItem(preference, mode); window.dispatchEvent(new Event(changed)); }
    catch (error) { setError(String(error)); }
    finally { setSaving(false); }
  };
  const label = appDefault === 'specific' ? 'Specific model' : routes[appDefault].name;
  return <>
    <label>AI mode <select aria-label="AI mode" value={value} disabled={disabled || saving} onChange={event => change(event.target.value as ModeChoice)}>
      <option value="default">App default · {label}</option>
      <option value="unity">Unity</option><option value="offline">Unity Offline</option><option value="specific">Specific model</option>
    </select></label>
    {target && value !== 'default' && value !== appDefault && <button type="button" disabled={disabled || saving} onClick={() => void save(value)}>Use as app default</button>}
    {error && <span role="alert">{error}</span>}
  </>;
}
