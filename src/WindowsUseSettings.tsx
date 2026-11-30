import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

export default function WindowsUseSettings() {
  const [enabled, setEnabled] = useState(false);
  const [limit, setLimit] = useState('200');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const validLimit = /^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 200;

  useEffect(() => {
    let active = true;
    void invoke<Record<string, string>>('ide_settings').then(settings => {
      if (!active) return;
      setEnabled(settings['cloudcode-windows-use'] === 'true');
      setLimit(settings['cloudcode-windows-use-limit'] || '200');
      setReady(true);
    }).catch(error => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, []);

  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      await invoke('ide_setting_write', {key: 'cloudcode-windows-use-limit', value: limit});
      await invoke('ide_setting_write', {key: 'cloudcode-windows-use', value: String(enabled)});
      setMessage('Windows-Use settings saved');
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  return <section className="cc-native-controls grid gap-3 rounded-lg border p-3" aria-label="Windows GUI Automation">
    <p className="rounded-md border border-amber-500/40 p-2"><strong>Controls your Windows desktop.</strong> Use Windows Sandbox or a virtual machine for destructive or untrusted tasks. Approved window titles and control labels may be included in model context.</p>
    <label><input type="checkbox" disabled={!ready || busy} checked={enabled} onChange={event => setEnabled(event.target.checked)} /> Enable Windows-Use in local Act Mode tasks</label>
    <label>Maximum Windows actions per task <input type="number" min={1} max={200} value={limit} disabled={!ready || busy} onChange={event => setLimit(event.target.value)} /></label>
    <p>Each action requires approval. CloudCode’s existing task limits still apply.</p>
    <button type="button" className="cc-btn cc-btn-primary justify-self-start" disabled={!ready || busy || !validLimit} onClick={() => void save()}>Save Windows-Use settings</button>
    {message && <p role="status">{message}</p>}
  </section>;
}
