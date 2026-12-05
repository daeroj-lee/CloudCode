import { invoke } from '@tauri-apps/api/core';
import { rustDesktop } from './rust-bridge';

let importedSSH = {};
export const workspaceView = workspace => ({ id: workspace.id, name: workspace.name, kind: importedSSH[workspace.id] ? 'ssh' : 'local', host: importedSSH[workspace.id]?.host || '', path: importedSSH[workspace.id]?.path || workspace.root });
const chatView = chat => ({ ...chat, createdAt: '', updatedAt: '' });

export async function prepareNativeIDE() {
  const boot = await rustDesktop.bootstrap();
  importedSSH = boot.importedSsh || {};
  const settings = new Map(Object.entries(await invoke('ide_settings')));
  const committed = new Map(settings);
  let queue = Promise.resolve();
  let failure = null;
  const storage = {
    getItem: key => settings.get(key) ?? null,
    setItem: (key, value) => {
      settings.set(key, String(value));
      const operation = queue.then(() => invoke('ide_setting_write', { key, value: String(value) }));
      queue = operation.then(() => { committed.set(key, String(value)); failure = null; }, error => {
        failure = error;
        const previous = committed.get(key);
        if (settings.get(key) === String(value)) { if (previous === undefined) settings.delete(key); else settings.set(key, previous); }
        window.dispatchEvent(new CustomEvent('cloudcode-native-storage-error', { detail: String(error) }));
      });
      return operation;
    },
    removeItem: key => {
      settings.delete(key);
      const operation = queue.then(() => invoke('ide_setting_write', { key, value: null }));
      queue = operation.then(() => { committed.delete(key); failure = null; }, error => { failure = error; const previous = committed.get(key); if (previous !== undefined && !settings.has(key)) settings.set(key, previous); window.dispatchEvent(new CustomEvent('cloudcode-native-storage-error', { detail: String(error) })); });
      return operation;
    },
    flush: async () => { await queue; if (failure) throw failure; }
  };
  settings.set('cloudcode-workspaces-v1', JSON.stringify(boot.profile.workspaces.map(workspaceView)));
  const metadata = async workspaceId => (await rustDesktop.listChats(workspaceId)).map(chatView);
  for (const workspace of boot.profile.workspaces) {
    let chats = await metadata(workspace.id);
    if (!chats.length) { await rustDesktop.createChat(workspace.id, 'Open chat'); chats = await metadata(workspace.id); }
    settings.set(`cloudcode-chats-${workspace.id}`, JSON.stringify(chats));
  }
  const fingerprints = new Map();
  const cacheChats = async workspaceId => { const chats = await metadata(workspaceId); settings.set(`cloudcode-chats-${workspaceId}`, JSON.stringify(chats)); return chats; };
  globalThis.cloudCodeStorage = storage;
  const bridge = {
    isNative: true,
    registerRepositoryWorkspace: async workspace => {
      const refreshed = await rustDesktop.bootstrap(); importedSSH = refreshed.importedSsh || {};
      const authoritative = refreshed.profile.workspaces.find(value => value.id === workspace.id);
      if (!authoritative) throw new Error('The native repository workspace could not be found.');
      if (!(await metadata(workspace.id)).length) await rustDesktop.createChat(workspace.id, 'Open chat');
      await cacheChats(workspace.id);
      return workspaceView(authoritative);
    },
    createSshWorkspace: async (name, alias, root) => bridge.registerRepositoryWorkspace(await invoke('ssh_workspace_create', { name, alias, root })),
    remoteWorkspace: workspaceId => importedSSH[workspaceId] || null,
    importedHosts: () => [...new Set(Object.values(importedSSH).map(value => value.host))].filter(Boolean).map(host => ({ id: host, name: host, enabled: false })),
    isWindowVisible: () => !document.hidden,
    flushPreferences: storage.flush,
    listChats: cacheChats,
    createChat: async (workspaceId, title) => { const chat = await rustDesktop.createChat(workspaceId, title); await cacheChats(workspaceId); return chatView(chat); },
    renameChat: async (workspaceId, chatId, title) => { await rustDesktop.renameChat(workspaceId, chatId, title); return (await cacheChats(workspaceId)).find(chat => chat.id === chatId); },
    deleteChat: async (workspaceId, chatId) => { await invoke('ide_chat_delete', { workspaceId, chatId }); let chats = await cacheChats(workspaceId); if (!chats.length) { await rustDesktop.createChat(workspaceId, 'Open chat'); chats = await cacheChats(workspaceId); } return { chats, activeChatId: chats[0].id }; },
    chooseWorkspaceFolder: async () => (await rustDesktop.selectWorkspace())?.root || null,
    createWorkspace: async (name, path) => {
      const selected = (await rustDesktop.bootstrap()).profile.workspaces.find(item => item.root === path);
      if (!selected) throw new Error('Use Choose folder to grant access through the native dialog.');
      const result = await invoke('ide_workspace_name', { workspaceId: selected.id, name });
      if (!(await metadata(selected.id)).length) await rustDesktop.createChat(selected.id, 'Open chat');
      await cacheChats(selected.id);
      return workspaceView(result);
    },
    renameWorkspace: async (workspaceId, name) => workspaceView(await invoke('ide_workspace_name', { workspaceId, name })),
    deleteWorkspace: async workspaceId => {
      const removed = await invoke('ide_workspace_remove', { workspaceId });
      if (removed) delete importedSSH[workspaceId];
      return removed;
    },
    listWorkspaceFiles: workspaceId => invoke('ide_tree', { workspaceId }),
    readWorkspaceFile: async (workspaceId, relativePath) => { const file = await rustDesktop.readFile(workspaceId, relativePath); fingerprints.set(`${workspaceId}:${relativePath}`, file.fingerprint); return file; },
    writeWorkspaceFile: async (workspaceId, relativePath, content) => { const identity = `${workspaceId}:${relativePath}`; const file = await rustDesktop.writeFile(workspaceId, relativePath, content, fingerprints.get(identity) || 'missing'); fingerprints.set(identity, file.fingerprint); return file; }
  };
  globalThis.cloudCodeDesktop = Object.freeze(bridge);
  return { boot, flush: storage.flush };
}
