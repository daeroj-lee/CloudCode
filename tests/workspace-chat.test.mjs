import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chatFile, createWorkspaceChat, deleteWorkspaceChat, deleteWorkspaceData, listWorkspaceChats, loadWorkspaceChat, normalizeChatSession, renameWorkspaceChat, saveWorkspaceChat, validChatId, validWorkspaceId } from '../desktop/workspace-chat.mjs';

test('workspace chat is saved in a separate file and restored', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cloudcode-chat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(loadWorkspaceChat(root, 'default'), null);
  const session = { messages: [{ role: 'user', content: 'continue' }, { role: 'assistant', content: 'Working', source: 'Ollama' }], usage: { model: { requests: 1 } } };
  saveWorkspaceChat(root, 'default', session);
  assert.deepEqual(loadWorkspaceChat(root, 'default'), session);
  assert.match(chatFile(root, 'default'), /workspaces[\\/]default[\\/]chat-history\.json$/);
});

test('workspace chat rejects path traversal and invalid messages', () => {
  assert.equal(validWorkspaceId('12345678-abcd'), true);
  assert.equal(validWorkspaceId('../outside'), false);
  assert.throws(() => chatFile('root', '../outside'), /Invalid workspace/);
  assert.throws(() => normalizeChatSession({ messages: [{ role: 'system', content: 'bad' }] }), /Invalid workspace chat message/);
  assert.equal(validChatId('main'), true);
  assert.equal(validChatId('chat-12345678-abcd'), true);
  assert.equal(validChatId('../outside'), false);
  assert.throws(() => chatFile('root', 'default', '../outside'), /Invalid chat/);
});

test('a workspace owns independent named chats and preserves the legacy main chat', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cloudcode-topics-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacy = { messages: [{ role: 'user', content: 'legacy topic' }], usage: {} };
  saveWorkspaceChat(root, 'default', legacy);
  assert.deepEqual(listWorkspaceChats(root, 'default').map(chat => chat.id), ['main']);
  assert.deepEqual(loadWorkspaceChat(root, 'default', 'main'), legacy);

  const created = createWorkspaceChat(root, 'default', 'Deployment question');
  const separate = { messages: [{ role: 'user', content: 'new topic' }], usage: {} };
  saveWorkspaceChat(root, 'default', separate, created.id);
  assert.deepEqual(loadWorkspaceChat(root, 'default', created.id), separate);
  assert.deepEqual(loadWorkspaceChat(root, 'default', 'main'), legacy);
  assert.equal(renameWorkspaceChat(root, 'default', created.id, 'Production deployment').title, 'Production deployment');

  const deleted = deleteWorkspaceChat(root, 'default', created.id);
  assert.equal(deleted.deleted, true);
  assert.equal(listWorkspaceChats(root, 'default').some(chat => chat.id === created.id), false);
  assert.equal(loadWorkspaceChat(root, 'default', created.id), null);
});

test('deleting a workspace permanently removes its chat directory but protects Default', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cloudcode-delete-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceId = '12345678-abcd';
  saveWorkspaceChat(root, workspaceId, { messages: [{ role: 'user', content: 'remove me' }], usage: {} });
  assert.equal(existsSync(chatFile(root, workspaceId)), true);
  assert.deepEqual(deleteWorkspaceData(root, workspaceId), { deleted: true });
  assert.equal(existsSync(chatFile(root, workspaceId)), false);
  assert.throws(() => deleteWorkspaceData(root, 'default'), /cannot be deleted/);
});


test('saved history preserves messages beyond the renderer page limit', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cloudcode-chat-long-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const messages = Array.from({ length: 350 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Message ${index}` }));
  saveWorkspaceChat(root, 'default', { messages, usage: {} }, 'main');
  assert.deepEqual(loadWorkspaceChat(root, 'default', 'main').messages, messages);
});
