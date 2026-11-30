const { contextBridge, ipcRenderer, webUtils } = require('electron');

function call(channel, ...args) {
  const result = ipcRenderer.sendSync(channel, ...args);
  if (!result?.ok) throw new Error(result?.error || 'Desktop storage is unavailable.');
  return result.value ?? null;
}

async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result?.ok) throw new Error(result?.error || 'Desktop action is unavailable.');
  return result.value ?? null;
}

contextBridge.exposeInMainWorld('cloudCodeStorage', Object.freeze({
  getItem: key => call('cloudcode-storage:get', key),
  setItem: (key, value) => { call('cloudcode-storage:set', key, value); },
  removeItem: key => { call('cloudcode-storage:remove', key); }
}));

contextBridge.exposeInMainWorld('cloudCodeDesktop', Object.freeze({
  windowId: () => call('cloudcode-window:id'),
  isWindowVisible: () => call('cloudcode-window:visible'),
  onWindowVisibility: callback => {
    const listener = (_event, visible) => callback(visible);
    ipcRenderer.on('cloudcode-window:visibility', listener);
    return () => ipcRenderer.removeListener('cloudcode-window:visibility', listener);
  },
  duckSettings: () => call('cloudcode-duck:settings'),
  saveDuckSettings: value => call('cloudcode-duck:save', value),
  publishDuckContext: value => ipcRenderer.send('cloudcode-duck:context', value),
  onDuckSettings: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('cloudcode-duck:settings-changed', listener);
    return () => ipcRenderer.removeListener('cloudcode-duck:settings-changed', listener);
  },
  onDuckPrompt: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('cloudcode-duck:prompt', listener);
    return () => ipcRenderer.removeListener('cloudcode-duck:prompt', listener);
  },
  onDuckStop: callback => {
    const listener = () => callback(); ipcRenderer.on('cloudcode-duck:stop', listener);
    return () => ipcRenderer.removeListener('cloudcode-duck:stop', listener);
  },
  addImageAttachment: (workspaceId, input) => invoke('cloudcode-image:add', workspaceId, input),
  readImageAttachment: (workspaceId, id, thumbnail = true) => invoke('cloudcode-image:read', workspaceId, id, thumbnail),
  attachWorkspaceItems: (workspaceId, files) => {
    const selected = Array.from(files || []).slice(0, 32).map(file => webUtils.getPathForFile(file)).filter(Boolean);
    return invoke('cloudcode-workspace:attach-items', workspaceId, selected);
  },
  respondToAgentApproval: (id, approved) => call('cloudcode-agent:approval-response', id, approved),
  setAgentAutoApprove: value => call('cloudcode-agent:auto-approve', value),
  onAgentApprovalRequired: callback => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('cloudcode-agent:approval-required', listener);
    return () => ipcRenderer.removeListener('cloudcode-agent:approval-required', listener);
  },
  gitRuntimeStatus: () => invoke('cloudcode-git:runtime-status'),
  installGitRuntime: provider => invoke('cloudcode-git:runtime-install', provider),
  startGitAuth: connection => invoke('cloudcode-git:auth-start', connection),
  createIssueTask: (workspaceId, request) => invoke('cloudcode-task:create', workspaceId, request),
  listIssueTasks: workspaceId => invoke('cloudcode-task:list', workspaceId),
  getIssueTask: (workspaceId, id) => invoke('cloudcode-task:get', workspaceId, id),
  provisionIssueTask: (workspaceId, id) => invoke('cloudcode-task:provision', workspaceId, id),
  resumeIssueTask: (workspaceId, id) => invoke('cloudcode-task:resume', workspaceId, id),
  cancelIssueTask: (workspaceId, id) => invoke('cloudcode-task:cancel', workspaceId, id),
  onIssueTaskState: callback => {
    const listener = (_event, task) => callback(task);
    ipcRenderer.on('cloudcode-task:state', listener);
    return () => ipcRenderer.removeListener('cloudcode-task:state', listener);
  },
  cancelGitAuth: () => invoke('cloudcode-git:auth-cancel'),
  openGitAuth: sessionId => invoke('cloudcode-git:auth-open', sessionId),
  onGitAuthProgress: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('cloudcode-git:auth-progress', listener);
    return () => ipcRenderer.removeListener('cloudcode-git:auth-progress', listener);
  },
  saveGitToken: value => invoke('cloudcode-git:save-token', value),
  gitConnectionStatus: connection => invoke('cloudcode-git:connection-status', connection),
  disconnectGit: connection => invoke('cloudcode-git:disconnect', connection),
  inspectRepository: workspaceId => invoke('cloudcode-git:inspect', workspaceId),
  cloneRepository: (workspaceId, request) => invoke('cloudcode-git:clone', workspaceId, request),
  runRepositoryOperation: (workspaceId, action, args) => invoke('cloudcode-git:operate', workspaceId, action, args),
  listForgeIssues: (connection, repository, filters) => invoke('cloudcode-forge:issues', connection, repository, filters),
  listForgeRepositories: (connection, page = 1) => invoke('cloudcode-forge:repositories', connection, page),
  listGitProfiles: connection => invoke('cloudcode-git:profiles', connection),
  getForgeIssue: (connection, repository, number) => invoke('cloudcode-forge:issue', connection, repository, number),
  listForgeChangeRequests: (connection, repository, filters) => invoke('cloudcode-forge:change-requests', connection, repository, filters),
  getForgeChangeRequest: (connection, repository, number) => invoke('cloudcode-forge:change-request', connection, repository, number),
  mutateForge: (connection, operation, data) => invoke('cloudcode-forge:mutate', connection, operation, data),
  comfySettings: () => call('cloudcode-comfy:settings'),
  saveComfySettings: value => call('cloudcode-comfy:save', value),
  testComfyConnection: value => invoke('cloudcode-comfy:test', value),
  onComfyTunnelState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-comfy:tunnel-state', listener);
    return () => ipcRenderer.removeListener('cloudcode-comfy:tunnel-state', listener);
  },
  manageApiProfile: (service, action, name) => call('cloudcode-api-key:manage', service, action, name),
  apiKeyStatus: () => call('cloudcode-api-key:status'),
  saveApiKey: key => call('cloudcode-api-key:save', key),
  saveCustomApiKey: value => call('cloudcode-api-key:save-custom', value),
  autorouteStatus: () => invoke('cloudcode-autoroute:status'),
  startAutoroute: () => invoke('cloudcode-autoroute:start'),
  syncAutorouteProviders: () => invoke('cloudcode-autoroute:sync-providers'),
  onAutorouteState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-autoroute:state', listener);
    return () => ipcRenderer.removeListener('cloudcode-autoroute:state', listener);
  },
  candidateUpdate: () => invoke('cloudcode-update:candidate'),
  updateState: () => invoke('cloudcode-update:state'),
  promoteVerifiedUpdate: () => invoke('cloudcode-update:promote'),
  openProviderLogin: provider => invoke('cloudcode-provider-login:open', provider),
  startProviderAuth: provider => invoke('cloudcode-auth:start', provider),
  installAntigravity: () => invoke('cloudcode-auth:install-antigravity'),
  submitAntigravityCode: (code, sessionId) => invoke('cloudcode-auth:submit-antigravity', code, sessionId),
  openProviderAuthUrl: (provider, url) => invoke('cloudcode-auth:open-url', provider, url),
  cancelProviderAuth: provider => invoke('cloudcode-auth:cancel', provider),
  onProviderAuthState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-auth:state', listener);
    return () => ipcRenderer.removeListener('cloudcode-auth:state', listener);
  },
  mcpConnectors: () => call('cloudcode-mcp:list'),
  saveMcpConnector: value => call('cloudcode-mcp:save', value),
  deleteMcpConnector: id => call('cloudcode-mcp:delete', id),
  inspectMcpConnector: id => invoke('cloudcode-mcp:inspect', id),
  onMcpStatus: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-mcp:status', listener);
    return () => ipcRenderer.removeListener('cloudcode-mcp:status', listener);
  },
  listChats: workspaceId => call('cloudcode-chat:list', workspaceId),
  createChat: (workspaceId, title) => call('cloudcode-chat:create', workspaceId, title),
  renameChat: (workspaceId, chatId, title) => call('cloudcode-chat:rename', workspaceId, chatId, title),
  deleteChat: (workspaceId, chatId) => call('cloudcode-chat:delete', workspaceId, chatId),
  loadChatHistory: (workspaceId, chatId) => call('cloudcode-chat:load', workspaceId, chatId),
  saveChatHistory: (workspaceId, chatId, session) => call('cloudcode-chat:save', workspaceId, chatId, session),
  listMemories: workspaceId => call('cloudcode-memory:list', workspaceId),
  saveMemory: (entry, id) => call('cloudcode-memory:save', entry, id),
  deleteMemory: id => call('cloudcode-memory:delete', id),
  deleteWorkspace: workspaceId => call('cloudcode-workspace:delete', workspaceId),
  saveSshProfiles: values => invoke('cloudcode-ssh-profiles:save', values),
  listWorkspaceFiles: workspaceId => invoke('cloudcode-workspace:list-files', workspaceId),
  readWorkspaceFile: (workspaceId, filePath) => invoke('cloudcode-workspace:read-file', workspaceId, filePath),
  writeWorkspaceFile: (workspaceId, filePath, content) => invoke('cloudcode-workspace:write-file', workspaceId, filePath, content),
  deleteWorkspacePath: (workspaceId, filePath) => invoke('cloudcode-workspace:delete-path', workspaceId, filePath),
  copyWorkspaceToSsh: (sourceId, destinationId) => invoke('cloudcode-workspace:copy-to-ssh', sourceId, destinationId),
  ensureRemoteWorkspace: workspaceId => invoke('cloudcode-workspace:ensure-remote', workspaceId),
  deleteRemoteWorkspace: workspaceId => invoke('cloudcode-workspace:delete-remote', workspaceId),
  runEditCommand: command => call('cloudcode-edit:run', command),
  openWindow: workspaceId => call('cloudcode-window:new', workspaceId),
  openLocalDialog: () => invoke('cloudcode-dialog:open-local-item'),
  chooseWorkspaceFolder: () => invoke('cloudcode-dialog:choose-workspace-folder'),
  terminalStart: terminalId => call('cloudcode-terminal:start', terminalId),
  terminalNew: () => call('cloudcode-terminal:new'),
  terminalActivate: terminalId => call('cloudcode-terminal:activate', terminalId),
  terminalClose: terminalId => call('cloudcode-terminal:close', terminalId),
  terminalWrite: (value, terminalId) => call('cloudcode-terminal:write', value, terminalId),
  terminalResize: (cols, rows, terminalId) => call('cloudcode-terminal:resize', cols, rows, terminalId),
  terminalRestart: terminalId => call('cloudcode-terminal:restart', terminalId),
  terminalConnectSsh: (alias, terminalId, allowForwardings = false) => call('cloudcode-terminal:ssh-connect', alias, terminalId, allowForwardings),
  terminalDisconnectSsh: (alias, terminalId) => call('cloudcode-terminal:ssh-disconnect', alias, terminalId),
  terminalStatus: terminalId => call('cloudcode-terminal:status', terminalId),
  antigravityServiceStatus: () => invoke('cloudcode-service:antigravity-status'),
  onServiceLog: callback => {
    const listener = (_event, entry) => callback(entry);
    ipcRenderer.on('cloudcode-service:log', listener);
    return () => ipcRenderer.removeListener('cloudcode-service:log', listener);
  },
  onTerminalData: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('cloudcode-terminal:data', listener);
    return () => ipcRenderer.removeListener('cloudcode-terminal:data', listener);
  },
  onTerminalExit: callback => {
    const listener = (_event, code) => callback(code);
    ipcRenderer.on('cloudcode-terminal:exit', listener);
    return () => ipcRenderer.removeListener('cloudcode-terminal:exit', listener);
  },
  onTerminalState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-terminal:state', listener);
    return () => ipcRenderer.removeListener('cloudcode-terminal:state', listener);
  },
  onMenuAction: callback => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('cloudcode-menu-action', listener);
    return () => ipcRenderer.removeListener('cloudcode-menu-action', listener);
  }
}));
