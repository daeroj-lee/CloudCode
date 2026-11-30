import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
type Server = { id: string; name: string; transport: string; url: string; command: string; args: string[] };
type View = Server & { hasToken: boolean; status: string; tools: { name: string; description: string }[] };
const blank = (): Server => ({ id: `mcp:${crypto.randomUUID()}`, name: '', transport: 'http', url: '', command: '', args: [] });
export default function NativeMcpPanel() {
  const [servers, setServers] = useState<View[]>([]), [draft, setDraft] = useState<Server>(blank);
  const [args, setArgs] = useState('[]'), [token, setToken] = useState(''), [busy, setBusy] = useState(''), [notice, setNotice] = useState('');
  const refresh = async () => setServers(await invoke<View[]>('mcp_connections'));
  useEffect(() => { let alive = true; void invoke<View[]>('mcp_connections').then(value => { if (alive) setServers(value); }).catch(error => { if (alive) setNotice(String(error)); }); return () => { alive = false; }; }, []);
  const action = async (id: string, operation: () => Promise<unknown>) => { setBusy(id); setNotice(''); try { await operation(); await refresh(); } catch (error) { setNotice(String(error)); await refresh().catch(() => {}); } finally { setBusy(''); } };
  return <section aria-label="Native MCP connections" className="space-y-3">
    <h3>MCP server connections</h3>
    <p>Servers connect only when requested. Local commands run on this computer, including in SSH workspaces. Every external tool call requires approval; Plan Mode does not expose MCP tools. Idle connections close after five minutes. External HTTP servers remain running.</p>
    <button disabled={Boolean(busy)} onClick={() => void action('refresh', refresh)}>Refresh MCP status</button>
    {servers.map(server => <article key={server.id} className="border border-white/10 rounded-lg p-3">
      <strong>{server.name}</strong><p>{server.transport} · {server.status} · {server.tools.length} tools · {server.hasToken ? 'Saved credential' : 'No bearer token'}</p>
      <button disabled={Boolean(busy)} onClick={() => { setDraft({ id: server.id, name: server.name, transport: server.transport, url: server.url, command: server.command, args: server.args }); setArgs(JSON.stringify(server.args)); setToken(''); }}>Edit server</button>
      <button disabled={Boolean(busy)} onClick={() => void action(server.id, () => invoke('mcp_connect', { serverId: server.id }))}>Connect and discover</button>
      <button disabled={Boolean(busy)} onClick={() => void action(server.id, () => invoke('mcp_disconnect', { serverId: server.id }))}>Disconnect</button>
      {busy === server.id && <button onClick={() => void invoke('mcp_cancel', { serverId: server.id }).catch(error => setNotice(String(error)))}>Cancel connection</button>}
      <details><summary>Available tools</summary>{server.tools.map(tool => <p key={tool.name}>{tool.name}: {tool.description}</p>)}</details>
    </article>)}
    {!servers.length && <p>No MCP servers saved in this Rust profile. Existing Electron and Codex configuration files remain unchanged.</p>}
    <form onSubmit={event => { event.preventDefault(); const secret = token; setToken(''); void action('save', async () => { const parsed: unknown = JSON.parse(args); if (!Array.isArray(parsed) || !parsed.every(value => typeof value === 'string')) throw new Error('Arguments must be a JSON array of strings.'); await invoke('mcp_save', { server: { ...draft, args: draft.transport === 'stdio' ? parsed : [], url: draft.transport === 'stdio' ? '' : draft.url, command: draft.transport === 'stdio' ? draft.command : '' }, token: secret || null }); setDraft(blank()); setArgs('[]'); }); }} className="workspace-dialog-fields">
      <fieldset disabled={Boolean(busy)}>
        <label>Name<input aria-label="MCP server name" maxLength={64} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>Transport<select aria-label="MCP transport" value={draft.transport} onChange={event => { setDraft({ ...draft, transport: event.target.value }); setToken(''); }}><option value="http">Streamable HTTP</option><option value="sse">Legacy SSE</option><option value="stdio">Local stdio process</option></select></label>
        {draft.transport === 'stdio' ? <><label>Executable<input aria-label="MCP executable" maxLength={4096} value={draft.command} onChange={event => setDraft({ ...draft, command: event.target.value })} /></label><label>Arguments (JSON array; no passwords)<textarea aria-label="MCP arguments" value={args} maxLength={32768} onChange={event => setArgs(event.target.value)} /></label></> : <><label>Server URL<input aria-label="MCP server URL" value={draft.url} maxLength={4096} onChange={event => setDraft({ ...draft, url: event.target.value })} /></label><label>Bearer token (optional; leave blank to retain)<input aria-label="MCP bearer token" type="password" autoComplete="off" maxLength={4096} value={token} onChange={event => setToken(event.target.value)} /></label></>}
        <button type="submit" disabled={!draft.name.trim()}>Save MCP server</button><button type="button" onClick={() => { setDraft(blank()); setArgs('[]'); setToken(''); }}>New server</button>
      </fieldset>
    </form>
    {notice && <p role="alert">{notice}</p>}
  </section>;
}
