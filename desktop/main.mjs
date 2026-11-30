import { ServiceLifecycle } from './service-lifecycle.mjs';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, screen, shell, webContents } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';
import { createCompanion } from '../server/app.mjs';
import { discoverHosts } from '../server/hosts.mjs';
import { listAgents } from '../server/agents.mjs';
import { apiKeyProviders, detectApiKeyProvider, normalizeCustomApiProvider } from './api-keys.mjs';
import { providerLoginUrl } from './external-links.mjs';
import { createWorkspaceChat, deleteWorkspaceChat, deleteWorkspaceData, listWorkspaceChats, loadWorkspaceChat, renameWorkspaceChat, saveWorkspaceChat, validWorkspaceId } from './workspace-chat.mjs';
import { createMemoryStore } from './memory-store.mjs';
import { setCustomFreeApiProvider, deleteCustomFreeApiProvider } from '../server/free-api.mjs';
import { inspectMcpConnector } from '../server/mcp-client.mjs';
import { discoverAiMemoryConnector, isLoopbackMcpUrl, normalizeMcpConnector, publicMcpConnector, validMcpConnectorId } from './mcp-connectors.mjs';
import { AntigravityService } from './antigravity-service.mjs';
import { ProviderAuthManager } from './provider-auth.mjs';
import { TerminalManager } from './terminal-manager.mjs';
import { McpService } from './mcp-service.mjs';
import { AgentLoop } from './agent-loop.mjs';
import { CommandExecutionService } from './command-execution-service.mjs';
import { ComfyClient, comfyBaseUrl } from './comfy-client.mjs';
import { ComfyToolService } from './comfy-tools.mjs';
import { ComfyTunnelService } from './comfy-tunnel.mjs';
import { WorkspaceToolService } from './workspace-tools.mjs';
import { readSelectedLocalItems } from './local-import.mjs';
import { normalizeCustomSkills } from '../server/context-mentions.mjs';
import { writeJsonAtomic } from './atomic-json.mjs';
import { ImageAttachmentStore, normalizeNativeImage } from './image-attachments.mjs';
import { DuckCompanion, duckSettings } from './duck-companion.mjs';
import { managedAlias, saveManagedSshConfig } from './managed-ssh-config.mjs';
import { normalizeSshProfiles } from './ssh-profile-settings.mjs';
import { copyLocalWorkspace, deleteRemoteWorkspace, prepareRemoteDestination } from './workspace-transfer.mjs';
import { stageWorkspaceAttachments } from './workspace-attachments.mjs';
import { installAntigravityCli } from './antigravity-installer.mjs';
import { AutorouteService } from './autoroute-service.mjs';
import { UpdateService } from './update-service.mjs';
import { GitService } from './git-service.mjs';
import { GitToolService } from './git-tools.mjs';
import { ForgeToolService } from './forge-tools.mjs';
import { ForgeRuntimeManager, ForgeService, forgeHost } from './forge-service.mjs';
import { GitBrowserAuth } from './git-browser-auth.mjs';
import { IssueTaskStore } from './issue-task-store.mjs';
import { IssueTaskService } from './issue-task-service.mjs';
import { connectionFromBinding, mergeRepositoryBinding, normalizeForgeConnection, normalizeForgeProfile } from '../server/forge-connection.mjs';

let server;
let storageFile;
let apiKeysFile;
let mcpConnectorsFile;
let desktopStorage = {};
let encryptedApiKeys = {};
let mcpConnectors = [];
let launchUrl = '';
const windows = new Set();
let terminalManager;
let memoryStore;
let mcpService;
const resourceServices = new ServiceLifecycle();
let agentLoop;
let commandExecution;
let duckCompanion;
let companion;
let autorouteService;
let updateService;
let comfyTunnelService;
let gitService;
let forgeService;
let forgeRuntimes;
let gitBrowserAuth;
let issueTasks;
const toolWorkspaceById = id => issueTasks?.workspace(id) || workspaceById(id);
let forgeTokensFile;
let encryptedForgeTokens = {};
const antigravityService = new AntigravityService();
const providerAuth = new ProviderAuthManager(process.env, pty);
let quitting = false;
let shutdownComplete = false;
const desktopDirectory = path.dirname(fileURLToPath(import.meta.url));
const editCommands = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
const healthCheckFile = process.argv.find(argument => argument.startsWith('--cloudcode-health-check='))?.slice('--cloudcode-health-check='.length) || '';
const validStorageKey = key => typeof key === 'string' && /^cloudcode-[a-zA-Z0-9:_.-]{1,120}$/.test(key);
const storageResult = action => {
  try { return { ok: true, value: action() }; }
  catch (error) { return { ok: false, error: error.message }; }
};
const saveDesktopStorage = () => writeJsonAtomic(storageFile, desktopStorage);
const saveApiKeys = () => writeJsonAtomic(apiKeysFile, encryptedApiKeys);
const saveMcpConnectors = () => writeJsonAtomic(mcpConnectorsFile, mcpConnectors);
const saveForgeTokens = () => writeJsonAtomic(forgeTokensFile, encryptedForgeTokens);
const forgeProfile = normalizeForgeProfile;
const forgeKey = (provider, host, profile = 'Default') => `${provider}:${forgeHost(host, provider === 'github' ? 'github.com' : 'gitlab.com')}${forgeProfile(profile) === 'Default' ? '' : `:${profile}`}`;
const forgeToken = (provider, host, profile) => {
  const encrypted = encryptedForgeTokens[forgeKey(provider, host, profile)];
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return '';
  try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); } catch { return ''; }
};
const savedSshProfiles = () => {
  try { return normalizeSshProfiles(JSON.parse(desktopStorage['cloudcode-ssh-profiles-v1'] || '[]')); }
  catch { return []; }
};
const storedPort = (key, fallback) => {
  const value = Number(desktopStorage[key]);
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : fallback;
};
const comfySettings = () => {
  const connectionMode = desktopStorage['cloudcode-comfyui-connection-mode'] === 'ssh' ? 'ssh' : 'local';
  const localPort = storedPort('cloudcode-comfyui-local-port', 8188);
  return {
    enabled: desktopStorage['cloudcode-comfyui-enabled'] === 'true',
    connectionMode,
    sshProfileId: desktopStorage['cloudcode-comfyui-ssh-profile-id'] || '',
    localPort,
    remotePort: storedPort('cloudcode-comfyui-remote-port', 8188),
    url: comfyBaseUrl(connectionMode === 'ssh' ? `http://127.0.0.1:${localPort}` : desktopStorage['cloudcode-comfyui-url'] || 'http://127.0.0.1:8188'),
    tunnel: comfyTunnelService?.snapshot?.() || { state: 'stopped', error: '' }
  };
};
const comfyTunnelOptions = settings => {
  if (settings.connectionMode !== 'ssh') return null;
  const profile = savedSshProfiles().find(item => item.id === settings.sshProfileId);
  if (!profile) throw new Error('Choose a saved SSH profile for remote ComfyUI.');
  if (profile.authMethod === 'password') throw new Error('Automatic ComfyUI tunneling requires key authentication or an existing OpenSSH config profile.');
  return { alias: managedAlias(profile), localPort: settings.localPort, remotePort: settings.remotePort };
};
const normalizeComfySettings = value => {
  if (!value || typeof value.enabled !== 'boolean') throw new Error('ComfyUI enabled state must be true or false.');
  const connectionMode = value.connectionMode === 'ssh' ? 'ssh' : value.connectionMode === 'local' || value.connectionMode === undefined ? 'local' : '';
  if (!connectionMode) throw new Error('Choose local or SSH ComfyUI connectivity.');
  const localPort = Number(value.localPort || 8188);
  const remotePort = Number(value.remotePort || 8188);
  if (![localPort, remotePort].every(item => Number.isInteger(item) && item >= 1 && item <= 65535)) throw new Error('ComfyUI ports must be between 1 and 65535.');
  const sshProfileId = typeof value.sshProfileId === 'string' ? value.sshProfileId : '';
  const url = comfyBaseUrl(connectionMode === 'ssh' ? `http://127.0.0.1:${localPort}` : value.url);
  const normalized = { enabled: value.enabled, connectionMode, sshProfileId, localPort, remotePort, url };
  if (connectionMode === 'ssh') comfyTunnelOptions(normalized);
  return normalized;
};
const prepareComfyConnection = async (settings = comfySettings(), force = false) => {
  const tunnel = comfyTunnelOptions(settings);
  if ((!settings.enabled && !force) || !tunnel) {
    await comfyTunnelService?.stop?.(true);
    return comfyTunnelService?.snapshot?.() || { state: 'stopped', error: '' };
  }
  return comfyTunnelService.ensure(tunnel);
};
const loadApiKeys = () => {
  if (!safeStorage.isEncryptionAvailable()) return;
  try {
    const saved = JSON.parse(readFileSync(apiKeysFile, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [service, stored] of Object.entries(saved)) {
      const provider = apiKeyProviders[service];
      try {
        if (provider && typeof stored === 'string') {
          const key = safeStorage.decryptString(Buffer.from(stored, 'base64'));
          if (!provider.pattern.test(key)) continue;
          encryptedApiKeys[service] = stored;
          process.env[provider.envKey] = key;
          continue;
        }
        if (!/^custom:[a-f0-9-]{8,64}$/i.test(service) || !stored || typeof stored !== 'object' || typeof stored.encrypted !== 'string') continue;
        const key = safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'));
        const custom = normalizeCustomApiProvider({ name: stored.name, baseUrl: stored.baseUrl, key });
        encryptedApiKeys[service] = { encrypted: stored.encrypted, name: custom.name, baseUrl: custom.baseUrl, custom: true };
        setCustomFreeApiProvider(service, { name: custom.name, baseUrl: custom.baseUrl, apiKey: custom.key });
      } catch { /* Ignore unreadable or copied encrypted values. */ }
    }
  } catch { encryptedApiKeys = {}; }
};
const autorouteProviderRecords = () => {
  if (!safeStorage.isEncryptionAvailable()) return [];
  return Object.entries(encryptedApiKeys).flatMap(([service, stored]) => {
    if (typeof stored !== 'string' || !apiKeyProviders[service]) return [];
    try {
      return [{ service, name: apiKeyProviders[service].name, key: safeStorage.decryptString(Buffer.from(stored, 'base64')) }];
    } catch { return []; }
  });
};
const loadMcpConnectors = () => {
  try {
    const saved = JSON.parse(readFileSync(mcpConnectorsFile, 'utf8'));
    if (!Array.isArray(saved)) return;
    mcpConnectors = saved.slice(0, 32).flatMap(item => {
      try {
        if (!validMcpConnectorId(item?.id)) return [];
        const normalized = normalizeMcpConnector({ ...item, token: '', confirmCommand: true });
        const encryptedToken = typeof item.encryptedToken === 'string' ? item.encryptedToken : '';
        if (encryptedToken && !safeStorage.isEncryptionAvailable()) return [];
        if (encryptedToken) safeStorage.decryptString(Buffer.from(encryptedToken, 'base64'));
        return [{ ...normalized, id: item.id, encryptedToken }];
      } catch { return []; }
    });
  } catch { mcpConnectors = []; }
};
const activeMcpConnectors = () => mcpConnectors.map(record => ({
  ...record,
  token: record.encryptedToken && safeStorage.isEncryptionAvailable()
    ? safeStorage.decryptString(Buffer.from(record.encryptedToken, 'base64')) : ''
}));
const publicMcpConnectors = () => mcpConnectors.map(record => ({ ...publicMcpConnector(record), ...(mcpService?.status(record.id) || {}) }));
const customSkills = () => {
  try { return normalizeCustomSkills(JSON.parse(desktopStorage['cloudcode-custom-skills-v1'] || '[]')); }
  catch { return []; }
};
const workspaceById = workspaceId => {
  if (!validWorkspaceId(workspaceId)) return null;
  try {
    const records = JSON.parse(desktopStorage['cloudcode-workspaces-v1'] || '[]');
    if (!Array.isArray(records)) return null;
    const workspace = records.find(item => item?.id === workspaceId);
    if (!workspace || !['local', 'ssh'].includes(workspace.kind) || typeof workspace.path !== 'string'
      || typeof workspace.host !== 'string') return null;
    return { id: workspace.id, kind: workspace.kind, path: workspace.path, host: workspace.host };
  } catch { return null; }
};

function createWindow(workspaceId = '') {
  if (!launchUrl) return null;
  const target = new URL(launchUrl);
  if (validWorkspaceId(workspaceId)) target.searchParams.set('workspace', workspaceId);
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f0f10',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin' ? {} : { titleBarOverlay: { color: '#0f0f10', symbolColor: '#a1a1aa', height: 36 } }),
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: true, preload: path.join(desktopDirectory, 'preload.cjs') }
  });
  window.setMenuBarVisibility(false);
  const publishVisibility = () => { if (!window.isDestroyed()) window.webContents.send('cloudcode-window:visibility', window.isVisible() && !window.isMinimized()); };
  for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, publishVisibility);
  window.webContents.on('did-finish-load', publishVisibility);
  const webContentsId = window.webContents.id;
  windows.add(window);
  window.on('focus', () => duckCompanion?.focusOwner(webContentsId));
  window.on('closed', () => { providerAuth.cancelOwner(webContentsId); gitBrowserAuth?.cancel(webContentsId); void issueTasks?.closeWindow(webContentsId); agentLoop?.cancelWindow(webContentsId); commandExecution?.cancel(webContentsId); terminalManager?.close(webContentsId); windows.delete(window); duckCompanion?.removeOwner(webContentsId); if (!windows.size) duckCompanion?.close(); });
  window.webContents.setWindowOpenHandler(({ url: targetUrl }) => { if (/^https:\/\//.test(targetUrl)) shell.openExternal(targetUrl); return { action: 'deny' }; });
  window.webContents.on('will-navigate', (event, targetUrl) => { if (targetUrl !== window.webContents.getURL()) event.preventDefault(); });
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable && !params.selectionText) return;
    const spelling = params.misspelledWord
      ? [...params.dictionarySuggestions.slice(0, 5).map(label => ({ label, click: () => window.webContents.replaceMisspelling(label) })),
        ...(params.dictionarySuggestions.length ? [] : [{ label: 'No spelling suggestions', enabled: false }]), { type: 'separator' }]
      : [];
    Menu.buildFromTemplate([...spelling, { role: 'undo', enabled: params.isEditable }, { role: 'redo', enabled: params.isEditable },
      { type: 'separator' }, { role: 'cut', enabled: params.isEditable }, { role: 'copy' }, { role: 'paste', enabled: params.isEditable }, { role: 'selectAll' }]).popup({ window });
  });
  window.loadURL(target.toString());
  if (healthCheckFile && path.isAbsolute(healthCheckFile)) {
    window.webContents.once('did-finish-load', () => {
      try { writeJsonAtomic(healthCheckFile, { ok: true, version: app.getVersion(), loadedAt: new Date().toISOString() }); }
      finally { setTimeout(() => app.quit(), 50); }
    });
  }
  return window;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
app.on('second-instance', () => {
  const window = createWindow();
  window?.show();
  window?.focus();
});

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  memoryStore = createMemoryStore(app.getPath('userData'));
  const imageStore = new ImageAttachmentStore({ root: app.getPath('userData'), normalize: bytes => normalizeNativeImage(nativeImage, bytes) });
  storageFile = path.join(app.getPath('userData'), 'workspace-storage.json');
  apiKeysFile = path.join(app.getPath('userData'), 'api-keys.enc.json');
  mcpConnectorsFile = path.join(app.getPath('userData'), 'mcp-connectors.enc.json');
  forgeTokensFile = path.join(app.getPath('userData'), 'git-connections.enc.json');
  updateService = new UpdateService({ userData: app.getPath('userData'), installDir: path.dirname(process.execPath), executable: process.execPath,
    version: app.getVersion(), packaged: app.isPackaged });
  process.env.CLOUDCODE_RUNTIME_DIR = path.join(app.getPath('userData'), 'runtime');
  try {
    const saved = JSON.parse(readFileSync(storageFile, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) desktopStorage = saved;
  } catch { desktopStorage = {}; }
  try {
    const saved = JSON.parse(readFileSync(forgeTokensFile, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) encryptedForgeTokens = saved;
  } catch { encryptedForgeTokens = {}; }
  const sendTerminalEvent = (id, channel, value) => {
    const sender = webContents.fromId(id);
    if (sender && !sender.isDestroyed()) sender.send(channel, value);
  };
  terminalManager = new TerminalManager({
    pty,
    localExecutable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    cwd: app.getPath('home'),
    env: process.env,
    emitData: (id, terminalId, data) => sendTerminalEvent(id, 'cloudcode-terminal:data', { terminalId, data }),
    emitState: (id, terminalId, state) => sendTerminalEvent(id, 'cloudcode-terminal:state', { terminalId, ...state }),
    emitExit: (id, terminalId, exitCode) => sendTerminalEvent(id, 'cloudcode-terminal:exit', { terminalId, exitCode })
  });
  commandExecution = new CommandExecutionService({
    localExecutable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    cwd: app.getPath('home'),
    env: process.env,
    emitData: (id, data, terminalId) => sendTerminalEvent(id, 'cloudcode-terminal:data', { terminalId: terminalId || terminalManager.activeId(id), data })
  });
  comfyTunnelService = new ComfyTunnelService();
  comfyTunnelService.on('status', state => {
    for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-comfy:tunnel-state', state);
  });
  const comfyTools = new ComfyToolService({ dataRoot: app.getPath('userData'), getSettings: comfySettings, prepareConnection: prepareComfyConnection, withConnection: run => resourceServices.use('comfy', run) });
  const workspaceTools = new WorkspaceToolService({ getWorkspace: toolWorkspaceById, terminalManager, commandExecution });
  const repositoryBindings = () => {
    try { const value = JSON.parse(desktopStorage['cloudcode-repository-bindings-v1'] || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
    catch { return {}; }
  };
  gitService = new GitService({
    getWorkspace: id => { const taskWorkspace = issueTasks?.workspace(id); if (taskWorkspace) return taskWorkspace; const workspace = workspaceById(id), binding = repositoryBindings()[id]; return workspace ? { ...workspace, profile: forgeProfile(binding?.profile), provider: binding?.provider } : null; },
    approve: (windowId, request) => agentLoop.requestApproval(windowId, request),
    onBinding: (workspaceId, binding) => { const taskWorkspace = issueTasks?.workspace(workspaceId); if (taskWorkspace) return mergeRepositoryBinding(null, { ...binding, profile: taskWorkspace.profile, provider: taskWorkspace.provider }); const previous = repositoryBindings(); const saved = mergeRepositoryBinding(previous[workspaceId], binding); desktopStorage['cloudcode-repository-bindings-v1'] = JSON.stringify({ ...previous, [workspaceId]: saved }); saveDesktopStorage(); return saved; },
    remoteCredential: async (workspace, args) => {
      if (!['push', 'fetch', 'pull', 'clone', 'ls-remote'].includes(args[0])) return null;
      const explicitUrl = args.find(value => typeof value === 'string' && /^https:\/\//i.test(value));
      const remote = explicitUrl || (issueTasks?.workspace(workspace.id) ? issueTasks.store.get(workspace.id).remote : repositoryBindings()[workspace.id]?.remote) || '';
      let parsed; try { parsed = new URL(remote); } catch { return null; }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
      const profile = forgeProfile(workspace.profile);
      const connection = connectionFromBinding({ provider: workspace.provider, hostname: parsed.hostname, repository: parsed.pathname.replace(/^\//, '').replace(/\.git$/, ''), profile });
      if (!connection) { if (profile !== 'Default') throw new Error('Choose an explicit GitHub or GitLab provider for this repository.'); return null; }
      const { provider } = connection;
      const token = forgeToken(provider, parsed.hostname, profile) || (profile === 'Default' ? await forgeRuntimes?.token(provider, parsed.hostname) : '');
      if (!token && profile !== 'Default') throw new Error(`Sign in to the ${profile} profile first.`);
      return token ? { hostname: parsed.hostname, username: 'oauth2', token } : null;
    },
    credentialEnvironment: async (workspace, args) => {
      if (!['push', 'fetch', 'pull', 'clone', 'ls-remote'].includes(args[0])) return {};
      const remote = args.find(value => typeof value === 'string' && /^https:\/\//i.test(value)) || (issueTasks?.workspace(workspace.id) ? issueTasks.store.get(workspace.id).remote : repositoryBindings()[workspace.id]?.remote) || '';
      let parsed; try { parsed = new URL(remote); } catch { return {}; }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return {};
      const profile = forgeProfile(workspace.profile);
      const connection = connectionFromBinding({ provider: workspace.provider, hostname: parsed.hostname, repository: parsed.pathname.replace(/^\//, '').replace(/\.git$/, ''), profile });
      if (!connection) { if (profile !== 'Default') throw new Error('Choose an explicit GitHub or GitLab provider for this repository.'); return {}; }
      const { provider } = connection;
      const token = forgeToken(provider, parsed.hostname, profile) || (profile === 'Default' ? await forgeRuntimes?.token(provider, parsed.hostname) : '');
      if (!token && profile !== 'Default') throw new Error(`Sign in to the ${profile} profile first.`);
      if (!token) return {};
      const helper = path.join(app.getPath('userData'), 'runtime', 'git-askpass.cmd');
      writeFileSync(helper, '@echo off\r\nset "p=%~1"\r\necho %p%| findstr /i "username" >nul && (echo oauth2) || (echo %CLOUDCODE_GIT_TOKEN%)\r\n', { encoding: 'utf8', mode: 0o700 });
      return { GIT_ASKPASS: helper, CLOUDCODE_GIT_TOKEN: token };
    }
  });
  const gitTools = new GitToolService(gitService);
  forgeRuntimes = new ForgeRuntimeManager(path.join(app.getPath('userData'), 'runtime'));
  forgeService = new ForgeService({
    getToken: async (provider, host, profile) => forgeToken(provider, host, profile) || ((!profile || profile === 'Default') ? await forgeRuntimes.token(provider, host) : ''),
    approve: (windowId, request) => agentLoop.requestApproval(windowId, request)
  });
  gitBrowserAuth = new GitBrowserAuth({
    runtime: forgeRuntimes,
    openExternal: url => shell.openExternal(url),
    saveToken: async (connection, token, signal) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable.');
      const probe = new ForgeService({ getToken: async () => token, approve: async () => false, fetchImpl: (url, options) => fetch(url, { ...options, signal }) });
      await probe.status(connection);
      signal.throwIfAborted();
      const key = forgeKey(connection.provider, connection.host, connection.profile), previous = encryptedForgeTokens[key];
      encryptedForgeTokens[key] = safeStorage.encryptString(token).toString('base64');
      try { saveForgeTokens(); }
      catch (error) { if (previous) encryptedForgeTokens[key] = previous; else delete encryptedForgeTokens[key]; throw error; }
    }
  });
  const forgeTools = new ForgeToolService({ forgeService, getBinding: workspaceId => { if (issueTasks?.workspace(workspaceId)) return issueTasks.store.get(workspaceId); return repositoryBindings()[workspaceId] || null; } });
  agentLoop = new AgentLoop({ terminalManager, commandExecution, comfyTools, workspaceTools, gitTools, forgeTools });
  agentLoop.on('approval', request => sendTerminalEvent(request.windowId, 'cloudcode-agent:approval-required', request));
  issueTasks = new IssueTaskService({ store: new IssueTaskStore(app.getPath('userData')), git: gitService,
    approve: (windowId, request) => agentLoop.requestApproval(windowId, request),
    cancelApproval: windowId => agentLoop.cancelRequest(windowId), getWorkspace: workspaceById,
    getIssue: (connection, repository, number) => forgeService.issue(connection, repository, number) });
  issueTasks.on('state', task => {
    const owner = issueTasks.owners.get(task.id);
    const target = owner && webContents.fromId(owner);
    if (target && !target.isDestroyed()) target.send('cloudcode-task:state', task);
  });
  loadApiKeys();
  const autorouteApiKey = `sk-cloudcode-${randomBytes(24).toString('hex')}`;
  process.env.AUTOROUTE_API_KEY = autorouteApiKey;
  autorouteService = new AutorouteService({ dataRoot: path.join(app.getPath('userData'), 'autoroute'), apiKey: autorouteApiKey, getProviderRecords: autorouteProviderRecords });
  autorouteService.on('log', entry => {
    for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-service:log', { service: 'Autoroute', ...entry });
  });
  autorouteService.on('status', state => {
    for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-autoroute:state', state);
  });
  loadMcpConnectors();
  const defaultAiMemory = mcpConnectors.some(record => record.name.toLowerCase() === 'ai-memory') ? null : discoverAiMemoryConnector(process.env);
  if (defaultAiMemory) {
    mcpConnectors.push({ ...defaultAiMemory, id: `mcp:${randomUUID()}`, encryptedToken: '' });
    saveMcpConnectors();
  }
  mcpService = new McpService();
  let mcpSync = Promise.resolve();
  const syncMcp = () => {
    mcpSync = mcpSync.catch(() => {}).then(() => mcpService.sync(activeMcpConnectors(), { allowRemote: desktopStorage['cloudcode-local-only'] !== 'true' }));
    return mcpSync;
  };
  resourceServices.register('mcp', { start: syncMcp, stop: () => mcpService.closeAll() });
  resourceServices.register('autoroute', { start: () => autorouteService.start(), stop: () => autorouteService.stop() });
  resourceServices.register('comfy', { start: () => prepareComfyConnection(), stop: () => comfyTunnelService.stop(true) });
  mcpService.on('status', state => {
    for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-mcp:status', state);
  });
  ipcMain.on('cloudcode-window:visible', event => { const owner = BrowserWindow.fromWebContents(event.sender); event.returnValue = { ok: true, value: Boolean(owner?.isVisible() && !owner?.isMinimized()) }; });
  ipcMain.on('cloudcode-storage:get', (event, key) => {
    event.returnValue = storageResult(() => {
      if (!validStorageKey(key)) throw new Error('Invalid CloudCode storage key.');
      return Object.hasOwn(desktopStorage, key) ? String(desktopStorage[key]) : null;
    });
  });
  ipcMain.on('cloudcode-window:id', event => {
    event.returnValue = storageResult(() => event.sender.id);
  });
  const isWorkspaceWindow = sender => windows.has(BrowserWindow.fromWebContents(sender));
  ipcMain.on('cloudcode-duck:settings', event => { event.returnValue = storageResult(() => {
    if (!isWorkspaceWindow(event.sender)) throw new Error('A CloudCode workspace is required.');
    return duckCompanion?.settings || duckSettings();
  }); });
  ipcMain.on('cloudcode-duck:save', (event, value) => { event.returnValue = storageResult(() => {
    if (!isWorkspaceWindow(event.sender) || !duckCompanion) throw new Error('The companion is not ready.');
    return duckCompanion.save(value);
  }); });
  ipcMain.on('cloudcode-duck:context', (event, value) => {
    if (!isWorkspaceWindow(event.sender) || !duckCompanion) return;
    try { duckCompanion.publish(BrowserWindow.fromWebContents(event.sender), value); } catch { /* Ignore invalid or stale renderer context. */ }
  });
  ipcMain.on('cloudcode-duck:action', (event, action, value) => { event.returnValue = storageResult(() => {
    if (!duckCompanion?.accepts(event.sender.id)) throw new Error('This action belongs to the desktop companion.');
    if (action === 'state') return duckCompanion.snapshot();
    if (action === 'submit') return duckCompanion.submit(value);
    if (action === 'expand' && typeof value === 'boolean') return duckCompanion.expand(value);
    if (action === 'open') return duckCompanion.openOwner();
    if (action === 'stop') return duckCompanion.stop();
    if (action === 'position') return duckCompanion.savePosition();
    if (action === 'drag') return duckCompanion.beginDrag();
    throw new Error('Unknown companion action.');
  }); });
  ipcMain.on('cloudcode-duck:move', (event, value) => { if (duckCompanion?.accepts(event.sender.id)) duckCompanion.move(value); });
  ipcMain.on('cloudcode-duck:hide', event => {
    if (duckCompanion?.accepts(event.sender.id)) duckCompanion.save({ ...duckCompanion.settings, enabled: false });
  });
  ipcMain.on('cloudcode-duck:passthrough', (event, value) => {
    if (duckCompanion?.accepts(event.sender.id) && typeof value === 'boolean') duckCompanion.window.setIgnoreMouseEvents(value, { forward: true });
  });
  ipcMain.handle('cloudcode-image:add', (_event, workspaceId, input) => storageResult(() => imageStore.add(workspaceId, input)));
  ipcMain.handle('cloudcode-image:read', (_event, workspaceId, id, thumbnail) => storageResult(() => imageStore.read(workspaceId, id, thumbnail === true)));
  ipcMain.handle('cloudcode-workspace:attach-items', async (event, workspaceId, selectedPaths) => {
    try {
      const workspace = workspaceById(workspaceId);
      if (!workspace) throw new Error('Choose a local-folder or SSH workspace before attaching files.');
      const terminal = terminalManager.snapshot(event.sender.id);
      const value = await stageWorkspaceAttachments({ workspace, selectedPaths, commandExecution, terminal, windowId: event.sender.id });
      return { ok: true, value };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-dialog:open-local-item', async event => {
    try {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const choice = await dialog.showMessageBox(owner, {
        type: 'question',
        title: 'Add to Local Explorer',
        message: 'Choose what to add to this workspace.',
        buttons: ['Select files', 'Select folder', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      });
      if (choice.response === 2) return { ok: true, value: { entries: [], skipped: [] } };
      const selection = await dialog.showOpenDialog(owner, {
        title: 'Add files or a folder to this workspace',
        properties: choice.response === 0 ? ['openFile', 'multiSelections'] : ['openDirectory'],
        filters: [{ name: 'Text and code files', extensions: ['txt', 'md', 'json', 'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'css', 'html', 'py', 'ps1', 'sh', 'yaml', 'yml', 'toml', 'xml', 'csv', 'sql', 'java', 'cs', 'go', 'rs', 'rb', 'php'] }]
      });
      if (selection.canceled) return { ok: true, value: { entries: [], skipped: [] } };
      return { ok: true, value: await readSelectedLocalItems(selection.filePaths) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-dialog:choose-workspace-folder', async event => {
    try {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const selection = await dialog.showOpenDialog(owner, { title: 'Choose a local workspace folder', properties: ['openDirectory', 'createDirectory'] });
      return { ok: true, value: selection.canceled ? '' : selection.filePaths[0] || '' };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-agent:approval-response', (event, approvalId, approved) => {
    event.returnValue = storageResult(() => agentLoop.resolveApproval(event.sender.id, approvalId, approved));
  });
  ipcMain.on('cloudcode-agent:auto-approve', (event, value) => {
    event.returnValue = storageResult(() => agentLoop.setApprovalPolicy(event.sender.id, value));
  });
  const forgeConnection = normalizeForgeConnection;
  for (const operation of ['create', 'list', 'get', 'provision', 'resume', 'cancel']) {
    ipcMain.handle(`cloudcode-task:${operation}`, async (event, workspaceId, value) => {
      try {
        if (!workspaceById(workspaceId)) throw new Error('Choose an available workspace.');
        let result;
        if (operation === 'create') { if (!listWorkspaceChats(app.getPath('userData'), workspaceId).some(chat => chat.id === value?.chatId)) throw new Error('Choose a chat belonging to this workspace.'); result = await issueTasks.create(event.sender.id, workspaceId, value || {}); }
        else if (operation === 'list') result = issueTasks.store.list(workspaceId);
        else if (operation === 'get') result = issueTasks.owned(event.sender.id, workspaceId, value);
        else if (operation === 'cancel') result = await issueTasks.cancel(event.sender.id, workspaceId, value);
        else result = await issueTasks.provision(event.sender.id, workspaceId, value, operation === 'resume');
        return { ok: true, value: result };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }
  ipcMain.handle('cloudcode-git:runtime-status', async () => {
    try { return { ok: true, value: { git: await gitService.version(), github: await forgeRuntimes.status('github'), gitlab: await forgeRuntimes.status('gitlab') } }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:runtime-install', async (_event, provider) => {
    try { return { ok: true, value: await forgeRuntimes.install(provider) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:auth-start', async (event, value) => {
    try {
      const connection = forgeConnection(value);
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable.');
      if (connection.provider !== 'github' && connection.profile !== 'Default') throw new Error('Named browser sign-in profiles currently support GitHub. Use encrypted token fallback for GitLab profiles.');
      const result = await gitBrowserAuth.start(event.sender.id, connection, progress => {
        if (!event.sender.isDestroyed()) event.sender.send('cloudcode-git:auth-progress', progress);
      });
      return { ok: true, value: result };
    }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:auth-cancel', event => {
    gitBrowserAuth.cancel(event.sender.id); return { ok: true };
  });
  ipcMain.handle('cloudcode-git:auth-open', async (event, sessionId) => {
    try { await gitBrowserAuth.open(event.sender.id, sessionId); return { ok: true }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:save-token', async (_event, value) => {
    try {
      const connection = forgeConnection(value), token = typeof value.token === 'string' ? value.token.trim() : '';
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable.');
      if (!token || token.length > 4096 || /[\0\r\n]/.test(token)) throw new Error('Enter a valid access token.');
      const key = forgeKey(connection.provider, connection.host, connection.profile), previous = encryptedForgeTokens[key];
      encryptedForgeTokens[key] = safeStorage.encryptString(token).toString('base64');
      try { const status = await forgeService.status(connection); saveForgeTokens(); return { ok: true, value: status }; }
      catch (error) { if (previous) encryptedForgeTokens[key] = previous; else delete encryptedForgeTokens[key]; throw error; }
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:connection-status', async (_event, value) => {
    try { return { ok: true, value: await forgeService.status(forgeConnection(value)) }; }
    catch (error) { return { ok: true, value: { ...forgeConnection(value), authenticated: false, account: '', error: error.message } }; }
  });
  ipcMain.handle('cloudcode-git:disconnect', async (_event, value) => {
    try { const connection = forgeConnection(value); delete encryptedForgeTokens[forgeKey(connection.provider, connection.host, connection.profile)]; saveForgeTokens(); return { ok: true, value: { ...connection, authenticated: false } }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-git:inspect', async (event, workspaceId) => {
    try { if (!workspaceById(workspaceId)) throw new Error('Choose a saved workspace. Task tools are bound through the task harness.'); return { ok: true, value: await gitService.execute(event.sender.id, workspaceId, 'status') }; }
    catch (error) { return { ok: false, error: error.message, details: error.details, code: error.code }; }
  });
  ipcMain.handle('cloudcode-git:clone', async (event, workspaceId, request) => {
    try { return { ok: true, value: await gitService.clone(event.sender.id, workspaceId, { ...request, profile: forgeProfile(request?.profile) }) }; }
    catch (error) { return { ok: false, error: error.message, details: error.details, code: error.code }; }
  });
  ipcMain.handle('cloudcode-git:operate', async (event, workspaceId, action, args) => {
    try { if (!workspaceById(workspaceId)) throw new Error('Choose a saved workspace. Task tools are bound through the task harness.'); return { ok: true, value: await gitService.execute(event.sender.id, workspaceId, action, args || {}) }; }
    catch (error) { return { ok: false, error: error.message, details: error.details, code: error.code }; }
  });
  ipcMain.handle('cloudcode-git:profiles', async (_event, value) => {
    try { const connection = forgeConnection(value); const prefix = forgeKey(connection.provider, connection.host); return { ok: true, value: ['Default', ...Object.keys(encryptedForgeTokens).filter(key => key.startsWith(prefix + ':')).map(key => key.slice(prefix.length + 1))] }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:repositories', async (_event, connection, page) => {
    try { return { ok: true, value: await forgeService.repositories(forgeConnection(connection), page) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:issues', async (_event, connection, repository, filters) => {
    try { return { ok: true, value: await forgeService.issues(forgeConnection(connection), repository, filters) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:issue', async (_event, connection, repository, number) => {
    try { return { ok: true, value: await forgeService.issue(forgeConnection(connection), repository, number) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:change-requests', async (event, connection, repository, filters) => {
    if (!isWorkspaceWindow(event.sender)) return { ok: false, error: 'A CloudCode workspace is required.' };
    try { return { ok: true, value: await forgeService.changeRequests(forgeConnection(connection), repository, filters) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:change-request', async (event, connection, repository, number) => {
    if (!isWorkspaceWindow(event.sender)) return { ok: false, error: 'A CloudCode workspace is required.' };
    try { return { ok: true, value: await forgeService.changeRequest(forgeConnection(connection), repository, number) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-forge:mutate', async (event, connection, operation, data) => {
    try { return { ok: true, value: await forgeService.mutate(event.sender.id, forgeConnection(connection), operation, data) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-comfy:settings', event => {
    event.returnValue = storageResult(comfySettings);
  });
  ipcMain.on('cloudcode-comfy:save', (event, value) => {
    let settings;
    event.returnValue = storageResult(() => {
      settings = normalizeComfySettings(value);
      const keys = ['cloudcode-comfyui-enabled', 'cloudcode-comfyui-url', 'cloudcode-comfyui-connection-mode', 'cloudcode-comfyui-ssh-profile-id', 'cloudcode-comfyui-local-port', 'cloudcode-comfyui-remote-port'];
      const previous = Object.fromEntries(keys.map(key => [key, desktopStorage[key]]));
      desktopStorage['cloudcode-comfyui-enabled'] = String(settings.enabled);
      desktopStorage['cloudcode-comfyui-url'] = settings.url;
      desktopStorage['cloudcode-comfyui-connection-mode'] = settings.connectionMode;
      desktopStorage['cloudcode-comfyui-ssh-profile-id'] = settings.sshProfileId;
      desktopStorage['cloudcode-comfyui-local-port'] = String(settings.localPort);
      desktopStorage['cloudcode-comfyui-remote-port'] = String(settings.remotePort);
      try { saveDesktopStorage(); }
      catch (error) {
        for (const key of keys) {
          if (previous[key] === undefined) delete desktopStorage[key];
          else desktopStorage[key] = previous[key];
        }
        throw error;
      }
      return comfySettings();
    });
    // Saving settings does not start a server or tunnel.
  });
  ipcMain.handle('cloudcode-comfy:test', async (_event, value) => {
    try {
      const settings = normalizeComfySettings({ ...comfySettings(), ...value });
      return await resourceServices.use('comfy', async () => {
        const tunnel = await prepareComfyConnection(settings, true);
        const status = await new ComfyClient({ dataRoot: app.getPath('userData'), baseUrl: settings.url }).status();
        return { ok: true, value: { ...status, tunnel } };
      });
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-storage:set', (event, key, value) => {
    event.returnValue = storageResult(() => {
      if (!validStorageKey(key) || typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 5 * 1024 * 1024) throw new Error('Invalid CloudCode storage value.');
      const previous = desktopStorage[key];
      desktopStorage[key] = value;
      try { saveDesktopStorage(); }
      catch (error) {
        if (previous === undefined) delete desktopStorage[key];
        else desktopStorage[key] = previous;
        throw error;
      }
      return null;
    });
  });
  ipcMain.on('cloudcode-storage:remove', (event, key) => {
    event.returnValue = storageResult(() => {
      if (!validStorageKey(key)) throw new Error('Invalid CloudCode storage key.');
      const previous = desktopStorage[key];
      delete desktopStorage[key];
      try { saveDesktopStorage(); }
      catch (error) { if (previous !== undefined) desktopStorage[key] = previous; throw error; }
      return null;
    });
  });
  ipcMain.handle('cloudcode-ssh-profiles:save', async (_event, values) => {
    try {
      const saved = await saveManagedSshConfig(values, os.homedir());
      desktopStorage['cloudcode-ssh-profiles-v1'] = JSON.stringify(saved.profiles);
      saveDesktopStorage();
      companion?.authorizeHosts(saved.aliases);
      return { ok: true, value: saved };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-edit:run', (event, command) => {
    event.returnValue = storageResult(() => {
      if (!editCommands.has(command)) throw new Error('Unsupported edit command.');
      event.sender[command]();
      return null;
    });
  });
  ipcMain.on('cloudcode-api-key:status', event => {
    event.returnValue = storageResult(() => Object.entries(encryptedApiKeys).map(([service, stored]) => typeof stored === 'string'
      ? { service, name: apiKeyProviders[service].name, custom: false }
      : { service, name: stored.name, baseUrl: stored.baseUrl, custom: true }));
  });
  ipcMain.handle('cloudcode-autoroute:status', async () => {
    try { return { ok: true, value: await autorouteService.status() }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-autoroute:start', async () => {
    try { return { ok: true, value: await resourceServices.use('autoroute', () => autorouteService.start()) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-autoroute:sync-providers', async () => {
    try { return { ok: true, value: await resourceServices.use('autoroute', () => autorouteService.syncProviders(autorouteProviderRecords())) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-update:candidate', async event => {
    if (!isWorkspaceWindow(event.sender)) return { ok: false, error: 'A CloudCode workspace is required.' };
    try { return { ok: true, value: await updateService.candidate() }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-update:state', async event => {
    if (!isWorkspaceWindow(event.sender)) return { ok: false, error: 'A CloudCode workspace is required.' };
    try { return { ok: true, value: await updateService.candidate() }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-update:promote', async event => {
    if (!isWorkspaceWindow(event.sender)) return { ok: false, error: 'A CloudCode workspace is required.' };
    try {
      const value = await updateService.promote();
      setTimeout(() => app.quit(), 100);
      return { ok: true, value };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-api-key:save', (event, value) => {
    event.returnValue = storageResult(() => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable. The API key was not saved.');
      const detected = detectApiKeyProvider(value);
      const encrypted = safeStorage.encryptString(detected.key).toString('base64');
      const previous = encryptedApiKeys[detected.service];
      encryptedApiKeys[detected.service] = encrypted;
      try { saveApiKeys(); }
      catch (error) {
        if (previous === undefined) delete encryptedApiKeys[detected.service];
        else encryptedApiKeys[detected.service] = previous;
        throw error;
      }
      process.env[detected.envKey] = detected.key;
      return { service: detected.service, name: detected.name };
    });
  });
  ipcMain.on('cloudcode-api-key:save-custom', (event, value) => {
    event.returnValue = storageResult(() => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable. The API key was not saved.');
      const custom = normalizeCustomApiProvider(value);
      const matching = Object.entries(encryptedApiKeys).find(([, stored]) => typeof stored === 'object'
        && stored.name.toLowerCase() === custom.name.toLowerCase() && stored.baseUrl === custom.baseUrl);
      const service = matching?.[0] || `custom:${randomUUID()}`;
      const record = { encrypted: safeStorage.encryptString(custom.key).toString('base64'), name: custom.name, baseUrl: custom.baseUrl, custom: true };
      const previous = encryptedApiKeys[service];
      encryptedApiKeys[service] = record;
      try { saveApiKeys(); }
      catch (error) {
        if (previous === undefined) delete encryptedApiKeys[service];
        else encryptedApiKeys[service] = previous;
        throw error;
      }
      setCustomFreeApiProvider(service, { name: custom.name, baseUrl: custom.baseUrl, apiKey: custom.key });
      return { service, name: custom.name, baseUrl: custom.baseUrl, custom: true };
    });
  });
  ipcMain.on('cloudcode-api-key:manage', (event, service, action, name) => {
    event.returnValue = storageResult(() => {
      if (!Object.hasOwn(encryptedApiKeys, service)) throw new Error('Saved API was not found.');
      const previous = encryptedApiKeys[service];
      if (action === 'rename') {
        if (!previous.custom || typeof name !== 'string' || !name.trim() || name.trim().length > 64) throw new Error('Enter a custom profile name up to 64 characters.');
        encryptedApiKeys[service] = { ...previous, name: name.trim() };
      } else if (action === 'delete') delete encryptedApiKeys[service];
      else throw new Error('Unsupported profile action.');
      try { saveApiKeys(); } catch (error) { encryptedApiKeys[service] = previous; throw error; }
      if (action === 'delete') {
        if (previous.custom) deleteCustomFreeApiProvider(service);
        else delete process.env[apiKeyProviders[service].envKey];
      } else setCustomFreeApiProvider(service, { ...encryptedApiKeys[service], apiKey: safeStorage.decryptString(Buffer.from(previous.encrypted, 'base64')) });
      return { saved: true };
    });
  });
  ipcMain.on('cloudcode-mcp:list', event => {
    event.returnValue = storageResult(publicMcpConnectors);
  });
  ipcMain.on('cloudcode-mcp:save', (event, value) => {
    event.returnValue = storageResult(() => {
      if (mcpConnectors.length >= 32) throw new Error('CloudCode supports up to 32 MCP connectors.');
      const normalized = normalizeMcpConnector(value);
      if (mcpConnectors.some(item => item.name.toLowerCase() === normalized.name.toLowerCase())) throw new Error('An MCP connector with this name already exists.');
      if (normalized.token && !safeStorage.isEncryptionAvailable()) throw new Error('Windows encrypted storage is unavailable. The MCP token was not saved.');
      const record = {
        ...normalized,
        id: `mcp:${randomUUID()}`,
        encryptedToken: normalized.token ? safeStorage.encryptString(normalized.token).toString('base64') : ''
      };
      delete record.token;
      mcpConnectors.push(record);
      try { saveMcpConnectors(); }
      catch (error) { mcpConnectors.pop(); throw error; }
      // Connect changed MCP settings on the next chat request.
      return { ...publicMcpConnector(record), ...mcpService.status(record.id) };
    });
  });
  ipcMain.on('cloudcode-mcp:delete', (event, id) => {
    event.returnValue = storageResult(() => {
      if (!validMcpConnectorId(id)) throw new Error('Invalid MCP connector identifier.');
      const index = mcpConnectors.findIndex(item => item.id === id);
      if (index < 0) throw new Error('MCP connector was not found.');
      const removed = mcpConnectors.splice(index, 1)[0];
      try { saveMcpConnectors(); }
      catch (error) { mcpConnectors.splice(index, 0, removed); throw error; }
      // Connect changed MCP settings on the next chat request.
      return { deleted: true };
    });
  });
  ipcMain.handle('cloudcode-mcp:inspect', async (_event, id) => {
    try {
      if (!validMcpConnectorId(id)) throw new Error('Invalid MCP connector identifier.');
      const record = mcpConnectors.find(item => item.id === id);
      if (!record) throw new Error('MCP connector was not found.');
      if (desktopStorage['cloudcode-local-only'] === 'true' && record.transport !== 'stdio' && !isLoopbackMcpUrl(record.url)) {
        throw new Error('Local-only mode blocks remote MCP connectors. Turn off local-only mode or use a connector on this PC.');
      }
      const token = record.encryptedToken ? safeStorage.decryptString(Buffer.from(record.encryptedToken, 'base64')) : '';
      return { ok: true, value: await inspectMcpConnector({ ...record, token }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-provider-login:open', async (_event, provider) => {
    try {
      await shell.openExternal(providerLoginUrl(provider));
      return { ok: true, value: { opened: true } };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-auth:start', async (event, provider) => {
    try { return { ok: true, value: await providerAuth.start(provider, event.sender.id) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-auth:submit-antigravity', async (event, code, sessionId) => {
    try { return { ok: true, value: await providerAuth.submitAntigravityCode(code, sessionId, event.sender.id) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-auth:install-antigravity', async event => {
    try {
      await installAntigravityCli();
      return { ok: true, value: await providerAuth.start('antigravity', event.sender.id) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-auth:open-url', async (event, provider, url) => {
    try {
      providerAuth.assertOwner(provider, event.sender.id);
      const approvedUrl = providerAuth.openUrl(provider, url);
      await shell.openExternal(approvedUrl);
      return { ok: true, value: { opened: true } };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-auth:cancel', async (event, provider) => {
    try { providerAuth.assertOwner(provider, event.sender.id); return { ok: true, value: providerAuth.cancel(provider) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-chat:list', (event, workspaceId) => {
    event.returnValue = storageResult(() => listWorkspaceChats(app.getPath('userData'), workspaceId));
  });
  ipcMain.on('cloudcode-chat:create', (event, workspaceId, title) => {
    event.returnValue = storageResult(() => createWorkspaceChat(app.getPath('userData'), workspaceId, title));
  });
  ipcMain.on('cloudcode-chat:rename', (event, workspaceId, chatId, title) => {
    event.returnValue = storageResult(() => renameWorkspaceChat(app.getPath('userData'), workspaceId, chatId, title));
  });
  ipcMain.on('cloudcode-chat:delete', (event, workspaceId, chatId) => {
    event.returnValue = storageResult(() => deleteWorkspaceChat(app.getPath('userData'), workspaceId, chatId));
  });
  ipcMain.on('cloudcode-chat:load', (event, workspaceId, chatId) => {
    event.returnValue = storageResult(() => loadWorkspaceChat(app.getPath('userData'), workspaceId, chatId));
  });
  ipcMain.on('cloudcode-chat:save', (event, workspaceId, chatId, session) => {
    event.returnValue = storageResult(() => saveWorkspaceChat(app.getPath('userData'), workspaceId, session, chatId));
  });
  ipcMain.on('cloudcode-memory:list', (event, workspaceId) => {
    event.returnValue = storageResult(() => memoryStore.list(workspaceId));
  });
  ipcMain.on('cloudcode-memory:save', (event, entry, id) => {
    event.returnValue = storageResult(() => memoryStore.save(entry, id));
  });
  ipcMain.on('cloudcode-memory:delete', (event, id) => {
    event.returnValue = storageResult(() => memoryStore.remove(id));
  });
  ipcMain.on('cloudcode-workspace:delete', (event, workspaceId) => {
    event.returnValue = storageResult(() => {
      const result = deleteWorkspaceData(app.getPath('userData'), workspaceId);
      memoryStore.removeWorkspace(workspaceId);
      return result;
    });
  });
  ipcMain.handle('cloudcode-workspace:list-files', async (event, workspaceId) => {
    try { return { ok: true, value: await workspaceTools.run(event.sender.id, workspaceId, 'list_directory', { path: '.', recursive: true, max_entries: 5000 }, async () => true, { silent: true }) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:read-file', async (event, workspaceId, filePath) => {
    try { return { ok: true, value: await workspaceTools.run(event.sender.id, workspaceId, 'read_file', { path: filePath }, async () => true, { silent: true }) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:write-file', async (event, workspaceId, filePath, content) => {
    try { return { ok: true, value: await workspaceTools.run(event.sender.id, workspaceId, 'write_file', { path: filePath, content }, async () => true, { silent: true }) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:delete-path', async (event, workspaceId, filePath) => {
    try { return { ok: true, value: await workspaceTools.deletePath(event.sender.id, workspaceId, filePath, { silent: true }) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:copy-to-ssh', async (event, sourceId, destinationId) => {
    try {
      const source = workspaceById(sourceId), destination = workspaceById(destinationId);
      if (source?.kind !== 'local' || !path.isAbsolute(source.path)) throw new Error('Choose a folder-backed local workspace to copy.');
      if (destination?.kind !== 'ssh') throw new Error('Choose an SSH workspace destination.');
      const terminal = terminalManager.snapshot(event.sender.id);
      if (terminal.backend !== 'ssh' || terminal.alias !== destination.host) throw new Error(`Connect the terminal to ${destination.host} before copying the workspace.`);
      return { ok: true, value: await copyLocalWorkspace({ source: source.path, alias: destination.host, destination: destination.path, commandExecution, windowId: event.sender.id, terminal }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:ensure-remote', async (event, workspaceId) => {
    try {
      const workspace = workspaceById(workspaceId);
      if (workspace?.kind !== 'ssh') throw new Error('Choose an SSH workspace.');
      const terminal = terminalManager.snapshot(event.sender.id);
      if (terminal.backend !== 'ssh' || terminal.alias !== workspace.host) throw new Error(`Connect the terminal to ${workspace.host} before preparing the remote folder.`);
      const resolvedPath = await prepareRemoteDestination(workspace.path, commandExecution, event.sender.id, terminal);
      return { ok: true, value: { ready: true, alias: workspace.host, path: workspace.path, resolvedPath } };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('cloudcode-workspace:delete-remote', async (event, workspaceId) => {
    try {
      const workspace = workspaceById(workspaceId);
      if (workspace?.kind !== 'ssh') throw new Error('Choose an SSH workspace.');
      const terminal = terminalManager.snapshot(event.sender.id);
      if (terminal.backend !== 'ssh' || terminal.alias !== workspace.host) throw new Error(`Connect the terminal to ${workspace.host} before deleting the remote folder.`);
      return { ok: true, value: await deleteRemoteWorkspace({ alias: workspace.host, destination: workspace.path, commandExecution, windowId: event.sender.id, terminal }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.on('cloudcode-window:new', (event, workspaceId) => {
    event.returnValue = storageResult(() => {
      if (workspaceId && !validWorkspaceId(workspaceId)) throw new Error('Invalid workspace identifier.');
      createWindow(workspaceId || '');
      return { opened: true };
    });
  });
  ipcMain.on('cloudcode-terminal:start', (event, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.startLocal(event.sender.id, 'start', terminalId));
  });
  ipcMain.on('cloudcode-terminal:new', event => {
    event.returnValue = storageResult(() => terminalManager.create(event.sender.id));
  });
  ipcMain.on('cloudcode-terminal:activate', (event, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.activate(event.sender.id, terminalId));
  });
  ipcMain.on('cloudcode-terminal:close', (event, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.closeTerminal(event.sender.id, terminalId));
  });
  ipcMain.on('cloudcode-terminal:write', (event, value, terminalId) => {
    event.returnValue = storageResult(() => {
      if (typeof value === 'string' && value.includes('\x03')) commandExecution.cancel(event.sender.id);
      return terminalManager.write(event.sender.id, value, terminalId);
    });
  });
  ipcMain.on('cloudcode-terminal:resize', (event, cols, rows, terminalId) => {
    event.returnValue = storageResult(() => {
      return terminalManager.resize(event.sender.id, cols, rows, terminalId);
    });
  });
  ipcMain.on('cloudcode-terminal:restart', (event, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.startLocal(event.sender.id, 'restart', terminalId));
  });
  ipcMain.on('cloudcode-terminal:ssh-connect', (event, alias, terminalId, allowForwardings) => {
    event.returnValue = storageResult(() => terminalManager.connectSsh(event.sender.id, alias, terminalId, allowForwardings === true));
  });
  ipcMain.on('cloudcode-terminal:ssh-disconnect', (event, alias, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.disconnectSsh(event.sender.id, alias, terminalId));
  });
  ipcMain.on('cloudcode-terminal:status', (event, terminalId) => {
    event.returnValue = storageResult(() => terminalManager.snapshot(event.sender.id, terminalId));
  });
  ipcMain.handle('cloudcode-service:antigravity-status', async () => ({ ok: true, value: await antigravityService.status() }));
  const { aliases } = await discoverHosts();
  const bundledAgents = await listAgents();
  companion = createCompanion({
    allowed: aliases,
    privacyMode: desktopStorage['cloudcode-local-only'] === 'true',
    memory: memoryStore,
    imageStore,
    mcp: mcpService,
    agentTools: agentLoop,
    taskExecution: issueTasks,
    autoroute: autorouteService,
    acquireResources: async (provider, { chat }) => {
      const releases = [];
      try {
        if (provider === 'autoroute') releases.push(await resourceServices.acquire('autoroute'));
        if (chat && activeMcpConnectors().length) {
          releases.push(await resourceServices.acquire('mcp'));
          await syncMcp();
        }
        return () => releases.reverse().forEach(release => release());
      } catch (error) { releases.reverse().forEach(release => release()); throw error; }
    },
    contextSettings: () => ({
      skills: customSkills(),
      connectors: publicMcpConnectors(),
      agents: bundledAgents
    }),
    onPrivacyChange: () => mcpService.closeAll()
  });
  server = companion.server;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  launchUrl = `http://127.0.0.1:${server.address().port}/#token=${companion.token}`;
  let savedDuck = {};
  try { savedDuck = JSON.parse(desktopStorage['cloudcode-duck-v1'] || '{}'); } catch { /* The companion is optional. */ }
  duckCompanion = new DuckCompanion({ BrowserWindow, screen, Menu, directory: desktopDirectory, url: launchUrl, settings: savedDuck,
    onSave: value => { desktopStorage['cloudcode-duck-v1'] = JSON.stringify(value); saveDesktopStorage();
      for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-duck:settings-changed', value);
    } });
  const sendMenuAction = action => {
    const window = BrowserWindow.getFocusedWindow();
    if (window && !window.isDestroyed()) window.webContents.send('cloudcode-menu-action', action);
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [{ label: 'New CloudCode Window', accelerator: 'Ctrl+Shift+N', click: () => createWindow() }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [
      { label: 'Settings…', accelerator: 'Ctrl+,', click: () => sendMenuAction('app-settings') },
      { label: 'Desktop companion', click: () => duckCompanion.save({ ...duckCompanion.settings, enabled: true }) },
      { type: 'separator' },
      { label: 'UI theme', submenu: [
        { label: 'Blue', click: () => sendMenuAction('theme-current') },
        { label: 'Dark', click: () => sendMenuAction('theme-dark') },
        { label: 'White', click: () => sendMenuAction('theme-light') }
      ] },
      { type: 'separator' }, { role: 'reload' }, { role: 'forceReload' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }
    ] },
    { label: 'Panels', submenu: [
      { label: 'Panel settings…', accelerator: 'Ctrl+Shift+P', click: () => sendMenuAction('panel-settings') },
      { label: 'AI model settings…', accelerator: 'Ctrl+Shift+M', click: () => sendMenuAction('model-settings') },
      { type: 'separator' },
      { label: 'Show all panels', click: () => sendMenuAction('show-all-panels') },
      { label: 'Reset panel layout', click: () => sendMenuAction('reset-panels') }
    ] },
    { label: 'Window', submenu: [{ label: 'New CloudCode Window', click: () => createWindow() }, { type: 'separator' }, { role: 'minimize' }, { role: 'zoom' }, { role: 'close' }] },
    { role: 'help', submenu: [] }
  ]));
  createWindow();
  if (process.argv.includes('--companion-character=orange-cat')) duckCompanion.save({ ...duckCompanion.settings, enabled: true, character: 'orange-cat' });
  else if (process.argv.includes('--show-companion')) duckCompanion.save({ ...duckCompanion.settings, enabled: true });
  else if (duckCompanion.settings.enabled) duckCompanion.show();
  providerAuth.on('state', state => {
    for (const window of windows) if (!window.isDestroyed() && (!state.owner || state.owner === window.webContents.id)) window.webContents.send('cloudcode-auth:state', state);
    // Authentication does not start the optional remote-control daemon.
  });
  antigravityService.on('log', entry => {
    for (const window of windows) if (!window.isDestroyed()) window.webContents.send('cloudcode-service:log', { service: 'Antigravity', ...entry });
  });



});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  duckCompanion?.dispose();
  providerAuth.stopAll();
  gitBrowserAuth?.close();
  const taskShutdown = Promise.allSettled([...windows].map(window => issueTasks?.closeWindow(window.webContents.id)));
  agentLoop?.close();
  commandExecution?.closeAll();
  const terminalShutdown = terminalManager?.closeAll();
  server?.close();
  void Promise.allSettled([taskShutdown, terminalShutdown, resourceServices.close(), antigravityService.stop(), autorouteService?.stop(), comfyTunnelService?.close(), mcpService?.closeAll(), gitService?.close()]).finally(() => {
    shutdownComplete = true;
    app.quit();
  });
});
