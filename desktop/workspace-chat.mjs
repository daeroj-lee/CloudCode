import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { imageReferences } from '../server/image-reference.mjs';

const maxBytes = 64 * 1024 * 1024;

export function validWorkspaceId(value) {
  return typeof value === 'string' && /^(?:default|[a-f0-9-]{8,64})$/i.test(value);
}

export function validChatId(value) {
  return value === 'main' || (typeof value === 'string' && /^chat-[a-f0-9-]{8,64}$/i.test(value));
}

function normalizeChatTitle(value) {
  const title = String(value || '').replace(/[\0\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('Enter a chat name.');
  return title.slice(0, 64);
}

function workspaceDirectory(root, workspaceId) {
  if (!validWorkspaceId(workspaceId)) throw new Error('Invalid workspace identifier.');
  return path.join(root, 'workspaces', workspaceId);
}

function chatIndexFile(root, workspaceId) {
  return path.join(workspaceDirectory(root, workspaceId), 'chats.json');
}

function legacyChatFile(root, workspaceId) {
  return path.join(workspaceDirectory(root, workspaceId), 'chat-history.json');
}

function normalizeChatIndex(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(item => {
    if (!item || !validChatId(item.id) || seen.has(item.id)) return [];
    seen.add(item.id);
    let title;
    try { title = normalizeChatTitle(item.title); } catch { return []; }
    return [{
      id: item.id,
      title,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date(0).toISOString(),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date(0).toISOString()
    }];
  }).slice(0, 100);
}

function writeChatIndex(root, workspaceId, chats) {
  const file = chatIndexFile(root, workspaceId);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(normalizeChatIndex(chats), null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, file);
}

export function listWorkspaceChats(root, workspaceId) {
  const file = chatIndexFile(root, workspaceId);
  let chats = [];
  try { chats = normalizeChatIndex(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (!chats.length) {
    const now = new Date().toISOString();
    chats = [{ id: 'main', title: 'Open chat', createdAt: now, updatedAt: now }];
    writeChatIndex(root, workspaceId, chats);
  }
  return chats;
}

export function createWorkspaceChat(root, workspaceId, title = 'New chat') {
  const chats = listWorkspaceChats(root, workspaceId);
  if (chats.length >= 100) throw new Error('This workspace already has 100 chats. Delete an old chat before creating another.');
  const now = new Date().toISOString();
  const chat = { id: `chat-${randomUUID()}`, title: normalizeChatTitle(title), createdAt: now, updatedAt: now };
  writeChatIndex(root, workspaceId, [chat, ...chats]);
  saveWorkspaceChat(root, workspaceId, { messages: [], usage: {} }, chat.id);
  return chat;
}

export function renameWorkspaceChat(root, workspaceId, chatId, title) {
  if (!validChatId(chatId)) throw new Error('Invalid chat identifier.');
  const chats = listWorkspaceChats(root, workspaceId);
  if (!chats.some(chat => chat.id === chatId)) throw new Error('Chat not found.');
  const next = chats.map(chat => chat.id === chatId ? { ...chat, title: normalizeChatTitle(title), updatedAt: new Date().toISOString() } : chat);
  writeChatIndex(root, workspaceId, next);
  return next.find(chat => chat.id === chatId);
}

export function deleteWorkspaceChat(root, workspaceId, chatId) {
  if (!validChatId(chatId)) throw new Error('Invalid chat identifier.');
  const chats = listWorkspaceChats(root, workspaceId);
  if (!chats.some(chat => chat.id === chatId)) throw new Error('Chat not found.');
  rmSync(chatFile(root, workspaceId, chatId), { force: true });
  if (chatId === 'main') rmSync(legacyChatFile(root, workspaceId), { force: true });
  const remaining = chats.filter(chat => chat.id !== chatId);
  if (remaining.length) {
    writeChatIndex(root, workspaceId, remaining);
    return { deleted: true, chats: remaining, activeChatId: remaining[0].id };
  }
  const now = new Date().toISOString();
  const fallback = [{ id: 'main', title: 'Open chat', createdAt: now, updatedAt: now }];
  writeChatIndex(root, workspaceId, fallback);
  return { deleted: true, chats: fallback, activeChatId: 'main' };
}

export function normalizeChatSession(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid workspace chat history.');
  const messages = Array.isArray(value.messages) ? value.messages.map(message => {
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') throw new Error('Invalid workspace chat message.');
    if (Buffer.byteLength(message.content, 'utf8') > 256 * 1024) throw new Error('A workspace chat message is too large.');
    const attachments = imageReferences(message.attachments);
    if (attachments.length && message.role !== 'user') throw new Error('Only user messages can have saved image attachments.');
    return {
      role: message.role,
      content: message.content,
      ...(attachments.length ? { attachments } : {}),
      ...(typeof message.source === 'string' && message.source.length <= 512 ? { source: message.source } : {})
    };
  }) : [];
  const usage = value.usage && typeof value.usage === 'object' && !Array.isArray(value.usage) ? value.usage : {};
  const normalized = { messages, usage };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > maxBytes) throw new Error('Workspace chat history exceeds the 64 MiB archive limit. Previous saved history was preserved.');
  return normalized;
}

export function chatFile(root, workspaceId, chatId) {
  const directory = workspaceDirectory(root, workspaceId);
  if (chatId === undefined) return path.join(directory, 'chat-history.json');
  if (!validChatId(chatId)) throw new Error('Invalid chat identifier.');
  return path.join(directory, 'chats', `${chatId}.json`);
}

export function loadWorkspaceChat(root, workspaceId, chatId) {
  const requestedChatId = chatId === undefined ? null : chatId;
  const file = chatFile(root, workspaceId, requestedChatId || undefined);
  try { return normalizeChatSession(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (error) {
    if (error?.code === 'ENOENT' && requestedChatId === 'main') {
      try { return normalizeChatSession(JSON.parse(readFileSync(legacyChatFile(root, workspaceId), 'utf8'))); }
      catch (legacyError) { if (legacyError?.code !== 'ENOENT') throw legacyError; }
    }
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function saveWorkspaceChat(root, workspaceId, session, chatId) {
  const normalized = normalizeChatSession(session);
  const file = chatFile(root, workspaceId, chatId);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, file);
  if (chatId !== undefined) {
    const chats = listWorkspaceChats(root, workspaceId);
    const now = new Date().toISOString();
    const existing = chats.find(chat => chat.id === chatId);
    const next = existing
      ? chats.map(chat => chat.id === chatId ? { ...chat, updatedAt: now } : chat)
      : [{ id: chatId, title: 'Open chat', createdAt: now, updatedAt: now }, ...chats];
    writeChatIndex(root, workspaceId, next);
  }
  return normalized;
}

export function deleteWorkspaceData(root, workspaceId) {
  if (!validWorkspaceId(workspaceId) || workspaceId === 'default') throw new Error('The default workspace cannot be deleted.');
  const directory = path.join(root, 'workspaces', workspaceId);
  rmSync(directory, { recursive: true, force: true });
  return { deleted: true };
}
