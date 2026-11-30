import { invoke } from '@tauri-apps/api/core';

export type Workspace = { id: string; name: string; root: string };
export type Profile = { schemaVersion: number; workspaces: Workspace[]; preferences: Record<string, string> };
export type Bootstrap = { profile: Profile; dataDirectory: string; migrated: string[]; importedSsh?: Record<string, { host: string; path: string }> };
export type FileEntry = { name: string; relativePath: string; directory: boolean; symlink: boolean };
export type DirectoryPage = { entries: FileEntry[]; truncated: boolean };
export type FileContent = { content: string; fingerprint: string };
export type ChatSummary = { id: string; title: string; total: number };
export type ChatPage = { id: string; title: string; total: number; offset: number; messages: string[] };

export const rustDesktop = Object.freeze({
  bootstrap: () => invoke<Bootstrap>('bootstrap'),
  selectWorkspace: () => invoke<Workspace | null>('select_workspace'),
  setPreference: (key: 'theme' | 'explorerVisible', value: string) => invoke<void>('set_preference', { key, value }),
  directory: (workspaceId: string, relativePath = '') => invoke<DirectoryPage>('read_directory', { workspaceId, relativePath }),
  readFile: (workspaceId: string, relativePath: string) => invoke<FileContent>('read_file', { workspaceId, relativePath }),
  writeFile: (workspaceId: string, relativePath: string, content: string, expected: string) => invoke<FileContent>('write_file', { workspaceId, relativePath, content, expected }),
  listChats: (workspaceId: string) => invoke<ChatSummary[]>('list_chats', { workspaceId }),
  createChat: (workspaceId: string, title: string) => invoke<ChatSummary>('create_chat', { workspaceId, title }),
  chatPage: (workspaceId: string, chatId: string, offset?: number) => invoke<ChatPage>('chat_page', { workspaceId, chatId, offset }),
  appendMessage: (workspaceId: string, chatId: string, content: string) => invoke<ChatPage>('append_message', { workspaceId, chatId, content }),
  renameChat: (workspaceId: string, chatId: string, title: string) => invoke<void>('rename_chat', { workspaceId, chatId, title }),
  windowAction: (action: 'minimize' | 'toggle_maximize' | 'close') => invoke<void>('window_action', { action })
});

export type RustDesktop = typeof rustDesktop;
