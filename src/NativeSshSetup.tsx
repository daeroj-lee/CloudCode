import { useEffect, useRef, useState } from 'react';
import { nativeRuntime as api, type NativeTarget } from './desktop/native-runtime';

export type SshTarget = Extract<NativeTarget, { kind: 'ssh' }>;
export type SshBinding = { host: string; path: string; remoteClone?: boolean };

type Props = {
  binding: SshBinding | null;
  initial: SshTarget | null;
  close: () => void;
  connect: (target: SshTarget, remember: boolean) => Promise<void>;
  createWorkspace?: (target: SshTarget) => void;
};

const validHost = (value: string) => /^(?!-)[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?$/.test(value);
const validRoot = (value: string) => value.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(value);
export const sshPreferenceKey = (workspace: string) => 'cloudcode-native-ssh-destination-' + workspace;

export function readSshPreference(workspace: string): SshTarget | null {
  const storage = (globalThis as typeof globalThis & { cloudCodeStorage?: Pick<Storage, 'getItem'> }).cloudCodeStorage;
  try {
    const value = JSON.parse(storage?.getItem(sshPreferenceKey(workspace)) || 'null') as SshTarget | null;
    if (value?.kind === 'ssh' && typeof value.alias === 'string' && validHost(value.alias)
      && typeof value.root === 'string' && validRoot(value.root) && Array.isArray(value.forwards)
      && value.forwards.length <= 10 && value.forwards.every(rule => rule && Number.isInteger(rule.localPort)
        && Number.isInteger(rule.remotePort))) return value;
  } catch { /* Ignore an unreadable preference and let the user set up a connection. */ }
  return null;
}

export default function NativeSshSetup({ binding, initial, close, connect, createWorkspace }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [hosts, setHosts] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [discoveryError, setDiscoveryError] = useState('');
  const [busy, setBusy] = useState(false);
  const [alias, setAlias] = useState(binding?.host || initial?.alias || '');
  const [root, setRoot] = useState(binding?.path.startsWith('/') ? binding.path : initial?.root || '');
  const [forwards, setForwards] = useState<SshTarget['forwards']>(initial?.forwards || []);
  const [remember, setRemember] = useState(true);
  const directoryLocked = !!binding?.remoteClone && binding.path.startsWith('/');
  useEffect(() => {
    dialog.current?.showModal();
    let alive = true;
    void api.sshConfigHosts().then(values => {
      if (alive) setHosts(values);
    }).catch(() => {
      if (alive) setDiscoveryError('Could not list OpenSSH aliases. You can still enter your destination.');
    });
    return () => { alive = false; };
  }, []);

  const submit = async () => {
    const destination = alias.trim();
    const directory = root;
    if (!validHost(destination)) {
      setError('Enter an SSH alias, a hostname, or user@hostname.');
      return;
    }
    if (!validRoot(directory)) {
      setError('Use an absolute remote directory that starts with /. For example, /home/user/project.');
      return;
    }
    const ports = forwards.map(rule => rule.localPort);
    if (new Set(ports).size !== ports.length || forwards.some(rule =>
      [rule.localPort, rule.remotePort].some(port => !Number.isInteger(port) || port < 1 || port > 65535))) {
      setError('Enter ports from 1 to 65535. Each local port must be unique.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      await connect({ kind: 'ssh', alias: destination, root: directory, forwards }, remember && !binding);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return <dialog ref={dialog} className="workspace-dialog native-ssh-dialog" aria-label="Add SSH connection" role="dialog"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); if (!busy) void submit(); }} noValidate>
      <div className="workspace-dialog-header"><h2>{binding ? 'Connect workspace over SSH' : 'Add SSH connection'}</h2></div>
      <div className="workspace-dialog-fields">
        {!binding && hosts.length > 0 && <label>OpenSSH hosts
          <select value={hosts.includes(alias) ? alias : ''} disabled={busy} onChange={event => {
            if (event.target.value) setAlias(event.target.value);
          }}>
            <option value="">Choose a host or enter a destination</option>
            {hosts.map(host => <option key={host} value={host}>{host}</option>)}
          </select>
        </label>}
        <label>SSH destination
          <input autoFocus={!binding} aria-label="SSH alias" placeholder="my-server or user@example.com" maxLength={128}
            value={alias} readOnly={!!binding} disabled={busy} autoComplete="off" spellCheck={false}
            onChange={event => setAlias(event.target.value)} />
        </label>
        {discoveryError && !binding && <p className="text-xs text-neutral-400" role="status">{discoveryError}</p>}
        <label>Remote workspace directory
          <input autoFocus={!!binding && !directoryLocked} placeholder="/home/user/project" maxLength={4096}
            value={root} readOnly={directoryLocked} disabled={busy} autoComplete="off" spellCheck={false}
            onChange={event => setRoot(event.target.value)} />
        </label>
        <p className="text-xs text-neutral-400">{directoryLocked
          ? 'This repository uses its saved SSH host and directory.'
          : 'Run pwd on the remote host to find the full path to your project.'}</p>
        {!binding && <label className="native-ssh-remember"><input type="checkbox" checked={remember} disabled={busy}
          onChange={event => setRemember(event.target.checked)} /> Remember this destination for this workspace</label>}
        <details>
          <summary>Port forwarding{forwards.length ? ' (' + forwards.length + ')' : ''}</summary>
          <div className="space-y-2 pt-2">
            {forwards.map((rule, index) => <div key={index} className="flex flex-wrap items-end gap-2">
              {(['localPort', 'remotePort'] as const).map(field => <label key={field}>{field === 'localPort' ? 'Local port' : 'Remote port'}
                <input type="number" min={1} max={65535} disabled={busy} value={rule[field] || ''}
                  onChange={event => setForwards(items => items.map((item, i) => i === index ? { ...item, [field]: Number(event.target.value) } : item))} />
              </label>)}
              <button type="button" className="cc-btn cc-btn-secondary" disabled={busy} aria-label={'Remove forwarding rule ' + (index + 1)}
                onClick={() => setForwards(items => items.filter((_, i) => i !== index))}>Remove</button>
            </div>)}
            <button type="button" className="cc-btn cc-btn-secondary" disabled={busy || forwards.length >= 10}
              onClick={() => setForwards(items => [...items, { localPort: 0, remotePort: 0 }])}>Add forwarding rule</button>
          </div>
        </details>
        <p className="text-xs text-neutral-400">For a new host, verify its fingerprint in your system terminal first. For a custom SSH port, use an OpenSSH alias.</p>
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      </div>
      <div className="workspace-dialog-actions">
        <button type="button" disabled={busy} onClick={close}>Cancel</button>
        {createWorkspace && <button type="button" disabled={busy || !validHost(alias.trim()) || !validRoot(root)} onClick={() => createWorkspace({ kind: 'ssh', alias: alias.trim(), root, forwards })}>Create new workspace</button>}
        <button type="submit" disabled={busy}>{busy ? 'Opening terminal…' : 'Review and connect'}</button>
      </div>
    </form>
  </dialog>;
}
