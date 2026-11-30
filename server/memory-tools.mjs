import { validWorkspaceId } from '../desktop/workspace-chat.mjs';

export const memoryToolDefinitions = Object.freeze([
  { type: 'function', function: { name: 'search_memory', description: 'Find durable user preferences, project facts, and past decisions relevant to the current workspace.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } } },
  { type: 'function', function: { name: 'store_memory', description: 'Save a durable fact or user preference explicitly established in the current conversation. Never store credentials, private keys, transient status, or unverified guesses.', parameters: { type: 'object', properties: { topic: { type: 'string' }, content: { type: 'string' }, scope: { type: 'string', enum: ['global', 'workspace-local'] } }, required: ['topic', 'content', 'scope'], additionalProperties: false } } }
]);

export function memoryPrompt(entries) {
  if (!entries?.length) return '';
  const lines = entries.slice(0, 6).map(entry => `- [${entry.scope}${entry.workspaceId ? `:${entry.workspaceId}` : ''}] ${entry.topic.replace(/\s+/g, ' ')}: ${entry.content.slice(0, 1200).replace(/\s+/g, ' ')}`);
  return `# Project Memory & Context\nThese local notes may be stale. Follow the current user's instructions when they differ from memory; verify facts before acting.\n${lines.join('\n')}`;
}

export function runMemoryTool(store, workspaceId, name, args) {
  if (!store || !validWorkspaceId(workspaceId)) throw new Error('Memory is unavailable for this workspace.');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid memory tool arguments.');
  if (name === 'search_memory') return store.search(args.query, workspaceId, 8);
  if (name === 'store_memory') {
    const { topic, content, scope } = args;
    return store.save({ topic, content, scope, workspaceId: scope === 'workspace-local' ? workspaceId : null });
  }
  throw new Error('Unknown memory tool.');
}
