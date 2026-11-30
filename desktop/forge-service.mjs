import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, text } from './git-service.mjs';
import { normalizeForgeConnection } from '../server/forge-connection.mjs';
function changeRequestBody(value = '') {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 64 * 1024) throw new Error('Pull-request description must be text of at most 64 KiB.');
  return value;
}

const releases = Object.freeze({
  github: {
    version: '2.103.3', executable: 'bin/gh.exe',
    assets: {
      x64: { name: 'gh_2.103.3_windows_amd64.zip', sha256: '98d0cfa794721665d7973dd728c78aff7bd836d58f10f6d7a03568eccb0a22e0' },
      arm64: { name: 'gh_2.103.3_windows_arm64.zip', sha256: '197211c98687d7770ac331fe8a3b6c198c389108c1536cdbedf659fe4703e484' }
    }, url: name => `https://github.com/cli/cli/releases/download/v2.103.3/${name}`
  },
  gitlab: {
    version: '1.126.0', executable: 'bin/glab.exe',
    assets: {
      x64: { name: 'glab_1.126.0_windows_amd64.zip', sha256: '44640759caed89c5fd2278bbf5ad43e5da30fdd2030242e4bef81c32ef9984bf' },
      arm64: { name: 'glab_1.126.0_windows_arm64.zip', sha256: '22b3749b5a0f49b69b8f0663d80103c87cf8b370ce17b0dc6e8d0d11746b1360' }
    }, url: name => `https://gitlab.com/gitlab-org/cli/-/releases/v1.126.0/downloads/${name}`
  }
});
export function archiveEntryIsSafe(value) {
  const entry = String(value || '').replaceAll('\\', '/');
  return Boolean(entry && entry.length <= 1024 && !entry.includes('\0') && !entry.startsWith('/') && !/^[a-z]:/i.test(entry)
    && !entry.split('/').some(part => part === '..'));
}
export function forgeHost(value, fallback) {
  const input = String(value || fallback).trim().toLowerCase();
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input)) throw new Error('Enter a valid Git host name.');
  return input;
}
const clean = value => String(value || '').replace(/[\0\r\n]/g, ' ').trim();
const projectPath = value => {
  const result = clean(value).replace(/^\//, '').replace(/\.git$/, '');
  if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(result)) throw new Error('Invalid repository name.');
  return result;
};
const issueNumber = value => { const number = Number(value); if (!Number.isInteger(number) || number < 1) throw new Error('Invalid issue number.'); return number; };
export class ForgeRuntimeManager {
  constructor(root, { runner = runProcess, fetchImpl = fetch } = {}) { this.root = root; this.runner = runner; this.fetch = fetchImpl; }
  target(provider) { const config = releases[provider]; return path.join(this.root, 'git-tools', provider, config.version, config.executable); }
  async status(provider) {
    const config = releases[provider], executable = this.target(provider);
    try { const result = await this.runner(executable, ['--version']); return { provider, installed: result.code === 0, version: config.version, executable }; }
    catch { return { provider, installed: false, version: config.version, executable }; }
  }
  async install(provider) {
    const config = releases[provider]; if (!config) throw new Error('Unknown Git provider.');
    const architecture = process.arch === 'arm64' ? 'arm64' : 'x64', asset = config.assets[architecture];
    const directory = path.dirname(path.dirname(this.target(provider))), archive = path.join(this.root, 'git-tools', `${provider}-${config.version}.zip`), temporary = `${directory}.install`;
    const response = await this.fetch(config.url(asset.name), { redirect: 'follow', signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Could not download ${provider} tooling (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error(`${provider} tool download failed verification.`);
    await mkdir(path.dirname(archive), { recursive: true }); await writeFile(archive, bytes, { mode: 0o600 }); await rm(temporary, { recursive: true, force: true });
    try {
      const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const quote = value => `'${value.replaceAll("'", "''")}'`;
      const listing = await this.runner(powershell, ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.IO.Compression.FileSystem; $a=[IO.Compression.ZipFile]::OpenRead(${quote(archive)}); try { $a.Entries | ForEach-Object FullName } finally { $a.Dispose() }`]);
      const entries = listing.stdout.split(/\r?\n/).filter(Boolean);
      if (listing.code || !entries.length || entries.some(entry => !archiveEntryIsSafe(entry))) throw new Error('Verified archive contains an unsafe path and was rejected.');
      const expanded = await this.runner(powershell, ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(temporary)} -Force`]);
      if (expanded.code) throw new Error('Could not extract the verified Git provider tool.');
      const found = await findExecutable(temporary, provider === 'github' ? 'gh.exe' : 'glab.exe');
      await mkdir(path.join(temporary, 'bin'), { recursive: true }); await rename(found, path.join(temporary, 'bin', path.basename(found)));
      await mkdir(path.dirname(directory), { recursive: true }); await rm(directory, { recursive: true, force: true }); await rename(temporary, directory);
    } finally { await rm(archive, { force: true }); await rm(temporary, { recursive: true, force: true }); }
    return this.status(provider);
  }
  async auth(provider, host, { onProgress = () => {}, signal, saveToken } = {}) {
    const state = await this.status(provider); if (!state.installed) throw new Error(`Install the managed ${provider} tool first.`);
    const hostname = forgeHost(host, provider === 'github' ? 'github.com' : 'gitlab.com');
    if (provider === 'github' && !saveToken) throw new Error('A secure profile credential store is required.');
    const authRoot = path.join(this.root, 'git-auth');
    await mkdir(authRoot, { recursive: true, mode: 0o700 });
    const config = provider === 'github' ? await mkdtemp(path.join(authRoot, 'login-')) : null;
    const env = provider === 'github' ? {
      GH_CONFIG_DIR: config, GH_TOKEN: '', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '',
      GH_DEBUG: '', DEBUG: '', GH_PROMPT_DISABLED: '', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1'
    } : {};
    try {
    const args = provider === 'github' ? ['auth', 'login', '--web', '--hostname', hostname, '--git-protocol', 'https', '--skip-ssh-key']
      : ['auth', 'login', '--web', '--hostname', hostname, '--git-protocol', 'https'];
    let output = '';
    const result = await this.runner(state.executable, args, { env, timeoutMs: 15 * 60 * 1000, signal, input: '\n', onOutput: chunk => {
      output = (output + chunk).slice(-8000);
      const code = output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0] || '';
      const urls = output.match(/https:\/\/[^\s<>"']+/g) || [];
      const url = urls.find(value => { try { const parsed = new URL(value); return parsed.hostname === hostname && !parsed.port && !parsed.username && !parsed.password && parsed.pathname === '/login/device'; } catch { return false; } }) || '';
      if (code || url) onProgress({ provider, host: hostname, code, url });
    } });
    signal?.throwIfAborted();
    if (result.code) throw new Error('Browser sign-in failed. Retry, or check your GitHub organization access and SSO session.');
    const storage = await this.runner(state.executable, ['auth', 'status', '--hostname', hostname], { env, signal });
    const storageReport = `${storage.stdout}\n${storage.stderr}`;
    if (storage.code || /plain\s*text|insecure storage|config(?:uration)? file/i.test(storageReport)
      || (provider === 'github' && !/\(keyring\)|credential (?:store|manager)/i.test(storageReport))) {
      throw new Error('Secure OS credential storage is required. Browser sign-in was not saved to this profile.');
    }
    if (provider === 'github') {
      const credential = await this.runner(state.executable, ['auth', 'token', '--hostname', hostname], { env, signal });
      signal?.throwIfAborted();
      const token = credential.stdout.trim();
      if (credential.code || !token || token.length > 4096 || /[\r\n\0]/.test(token)) throw new Error('Could not retrieve the authenticated profile credential.');
      await saveToken(token);
    }
    return { provider, host: hostname, authenticated: true };
    } finally { if (config) await rm(config, { recursive: true, force: true }); }
  }
  async token(provider, host) {
    const state = await this.status(provider);
    if (!state.installed) return '';
    const hostname = forgeHost(host, provider === 'github' ? 'github.com' : 'gitlab.com');
    if (provider === 'github') {
      const result = await this.runner(state.executable, ['auth', 'token', '--hostname', hostname]);
      return result.code ? '' : result.stdout.trim();
    }
    const result = await this.runner(state.executable, ['auth', 'status', '--hostname', hostname, '--show-token']);
    if (result.code) return '';
    const report = `${result.stdout}\n${result.stderr}`;
    const match = /(?:token|access token)\s*:\s*([^\s]+)/i.exec(report);
    return match?.[1] || '';
  }
}
async function findExecutable(root, name) {
  const { readdir } = await import('node:fs/promises');
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name); if (entry.isFile() && entry.name.toLowerCase() === name) return candidate;
    if (entry.isDirectory()) { try { return await findExecutable(candidate, name); } catch { /* Continue. */ } }
  }
  throw new Error(`Verified archive did not contain ${name}.`);
}

export class ForgeService {
  constructor({ getToken, approve, fetchImpl = fetch }) { this.getToken = getToken; this.approve = approve; this.fetch = fetchImpl; }
  async request(connection, method, route, body) {
    connection = normalizeForgeConnection(connection);
    const provider = connection.provider, host = forgeHost(connection.host, provider === 'github' ? 'github.com' : 'gitlab.com'), token = await this.getToken(provider, host, connection.profile);
    if (!token) throw new Error(`Sign in to the ${connection.profile} profile on ${host} first.`);
    const base = provider === 'github' ? `https://${host}/api/v3` : `https://${host}/api/v4`;
    const url = provider === 'github' && host === 'github.com' ? `https://api.github.com${route}` : `${base}${route}`;
    const response = await this.fetch(url, { method, redirect: 'error', headers: provider === 'github'
      ? { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
      : { 'PRIVATE-TOKEN': token, Accept: 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { ...(provider === 'github' ? { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } : { 'PRIVATE-TOKEN': token, Accept: 'application/json' }), 'Content-Type': 'application/json' } }) });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      if (provider === 'github' && response.status === 403 && response.headers.get('x-github-sso')?.includes('required')) throw new Error(`Company SSO authorization is required for the ${connection.profile} profile on ${host}. Authorize this account credential for your organization in GitHub, then reload repositories. Other profiles were not used.`);
      throw new Error(`${host} returned HTTP ${response.status} for profile ${connection.profile}: ${clean(payload?.message || payload?.error || 'request failed').slice(0, 500)}`);
    }
    return payload;
  }
  async status(connection) {
    const route = connection.provider === 'github' ? '/user' : '/user';
    const user = await this.request(connection, 'GET', route);
    return { provider: connection.provider, host: connection.host, authenticated: true, account: user.login || user.username || user.name || '', capabilities: ['repositories', 'issues', 'boards', 'changeRequests'] };
  }
  async repositories(connection, page = 1) {
    if (!Number.isInteger(page) || page < 1 || page > 10000) throw new Error('Invalid repository page.');
    const route = connection.provider === 'github' ? `/user/repos?per_page=50&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member` : `/projects?membership=true&per_page=50&page=${page}&order_by=last_activity_at`;
    const items = await this.request(connection, 'GET', route);
    if (!Array.isArray(items)) throw new Error('Provider returned an invalid repository list.');
    return { repositories: items.map(item => ({ id: String(item.id), name: item.full_name || item.path_with_namespace, url: item.clone_url || item.http_url_to_repo, branch: item.default_branch || 'main', private: Boolean(item.private || item.visibility === 'private') })), nextPage: items.length === 50 ? page + 1 : null };
  }
  async issues(connection, repository, filters = {}) {
    const repo = projectPath(repository), query = new URLSearchParams({ per_page: String(Math.min(100, Math.max(1, Number(filters.limit) || 50))) });
    if (connection.provider === 'github') query.set('state', filters.state === 'closed' ? 'closed' : filters.state === 'all' ? 'all' : 'open');
    else if (filters.state === 'closed') query.set('state', 'closed');
    else if (filters.state === 'open') query.set('state', 'opened');
    const route = connection.provider === 'github' ? `/repos/${repo}/issues?${query}` : `/projects/${encodeURIComponent(repo)}/issues?${query}`;
    const items = await this.request(connection, 'GET', route);
    return items.filter(item => !item.pull_request).map(item => ({ id: String(item.id), number: item.number || item.iid, title: item.title, body: item.body || item.description || '', state: item.state === 'opened' ? 'open' : item.state, url: item.html_url || item.web_url, author: item.user?.login || item.author?.username || '', assignees: (item.assignees || []).map(value => value.login || value.username), labels: (item.labels || []).map(value => typeof value === 'string' ? value : value.name), milestone: item.milestone?.title || '', updatedAt: item.updated_at }));
  }
  async issue(connection, repository, number) {
    const repo = projectPath(repository), id = issueNumber(number), route = connection.provider === 'github' ? `/repos/${repo}/issues/${id}` : `/projects/${encodeURIComponent(repo)}/issues/${id}`;
    const item = await this.request(connection, 'GET', route);
    const commentsRoute = connection.provider === 'github' ? `${route}/comments?per_page=100` : `${route}/notes?per_page=100`;
    const comments = await this.request(connection, 'GET', commentsRoute);
    return { number: item.number || item.iid, title: item.title, body: item.body || item.description || '', state: item.state, url: item.html_url || item.web_url, comments: comments.map(note => ({ id: String(note.id), body: note.body, author: note.user?.login || note.author?.username || '', createdAt: note.created_at })) };
  }
  async changeRequests(connection, repository, { state = 'open', page = 1 } = {}) {
    connection = normalizeForgeConnection(connection);
    if (!['open', 'closed', 'all'].includes(state) || !Number.isInteger(page) || page < 1 || page > 10000) throw new Error('Invalid pull-request filter or page.');
    const repo = projectPath(repository);
    const base = connection.provider === 'github' ? `/repos/${repo}/pulls` : `/projects/${encodeURIComponent(repo)}/merge_requests`;
    const providerState = connection.provider === 'gitlab' && state === 'open' ? 'opened' : state;
    const items = await this.request(connection, 'GET', `${base}?state=${providerState}&per_page=30&page=${page}`);
    if (!Array.isArray(items)) throw new Error('Provider returned an invalid pull-request list.');
    return { requests: items.map(item => this.changeRequestSummary(connection, repo, item)), nextPage: items.length === 30 ? page + 1 : null };
  }
  changeRequestSummary(connection, repository, item) {
    const number = issueNumber(item.number || item.iid);
    return { id: String(item.id), number, title: item.title, body: item.body || item.description || '', state: item.merged_at || item.state === 'merged' ? 'merged' : item.state,
      draft: item.draft === true || item.work_in_progress === true || /^Draft:/i.test(item.title || ''), author: item.user?.login || item.author?.username || '',
      sourceBranch: item.head?.ref || item.source_branch || '', targetBranch: item.base?.ref || item.target_branch || '',
      url: `https://${connection.host}/${repository}/${connection.provider === 'github' ? 'pull' : '-/merge_requests'}/${number}` };
  }
  async changeRequest(connection, repository, number) {
    connection = normalizeForgeConnection(connection);
    const repo = projectPath(repository), id = issueNumber(number);
    const route = connection.provider === 'github' ? `/repos/${repo}/pulls/${id}` : `/projects/${encodeURIComponent(repo)}/merge_requests/${id}`;
    const item = await this.request(connection, 'GET', route);
    const comments = await this.request(connection, 'GET', connection.provider === 'github' ? `/repos/${repo}/issues/${id}/comments?per_page=100` : `${route}/notes?per_page=100`);
    return { ...this.changeRequestSummary(connection, repo, item), comments: comments.map(note => ({ id: String(note.id), body: note.body, author: note.user?.login || note.author?.username || '' })) };
  }
  async mutate(windowId, connection, operation, data, { validate = () => {} } = {}) {
    connection = normalizeForgeConnection(connection);
    if (operation === 'change-request') {
      data = { ...data, title: text(data.title, 'title', 248), body: changeRequestBody(data.body), sourceBranch: text(data.sourceBranch, 'source branch', 200), targetBranch: text(data.targetBranch, 'target branch', 200), draft: data.draft !== false };
      if (data.sourceBranch === data.targetBranch) throw new Error('Source and target branches must be different.');
    }
    validate();
    const approved = await this.approve(windowId, { action: 'forge_mutation', summary: `${operation} using ${connection.provider} profile ${connection.profile} on ${connection.host}: ${clean(JSON.stringify(data)).slice(0, 1000)}` });
    if (!approved) return { status: 'rejected' };
    validate();
    const repo = projectPath(data.repository);
    if (operation === 'create-issue') return this.request(connection, 'POST', connection.provider === 'github' ? `/repos/${repo}/issues` : `/projects/${encodeURIComponent(repo)}/issues`, connection.provider === 'github' ? { title: text(data.title, 'title', 256), body: String(data.body || '') } : { title: text(data.title, 'title', 256), description: String(data.body || '') });
    if (operation === 'change-request') return this.request(connection, 'POST', connection.provider === 'github' ? `/repos/${repo}/pulls` : `/projects/${encodeURIComponent(repo)}/merge_requests`, connection.provider === 'github'
      ? { title: data.title, body: data.body, head: data.sourceBranch, base: data.targetBranch, draft: data.draft }
      : { title: `${data.draft && !/^Draft:/i.test(data.title) ? 'Draft: ' : ''}${data.title}`, description: data.body, source_branch: data.sourceBranch, target_branch: data.targetBranch });
    const id = issueNumber(data.number), route = connection.provider === 'github' ? `/repos/${repo}/issues/${id}` : `/projects/${encodeURIComponent(repo)}/issues/${id}`;
    if (operation === 'comment') return this.request(connection, 'POST', connection.provider === 'github' ? `${route}/comments` : `${route}/notes`, { body: text(data.body, 'comment', 64 * 1024) });
    if (operation === 'update-issue') return this.request(connection, connection.provider === 'github' ? 'PATCH' : 'PUT', route, connection.provider === 'github'
      ? { ...(data.title ? { title: text(data.title, 'title', 256) } : {}), ...(data.body !== undefined ? { body: String(data.body) } : {}), ...(data.state ? { state: data.state } : {}) }
      : { ...(data.title ? { title: text(data.title, 'title', 256) } : {}), ...(data.body !== undefined ? { description: String(data.body) } : {}), ...(data.state ? { state_event: data.state === 'closed' ? 'close' : 'reopen' } : {}) });
    throw new Error('Unsupported forge mutation.');
  }
}
