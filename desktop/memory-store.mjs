import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validWorkspaceId } from './workspace-chat.mjs';

const validId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
const terms = value => [...new Set((value.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || []))];

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid memory entry.');
  const topic = typeof value.topic === 'string' ? value.topic.trim() : '';
  const content = typeof value.content === 'string' ? value.content.trim() : '';
  if (!topic || Buffer.byteLength(topic) > 120 || !content || Buffer.byteLength(content) > 4096) throw new Error('Memory topic or content is empty or too large.');
  if (!['global', 'workspace-local'].includes(value.scope)) throw new Error('Choose global or workspace-local memory scope.');
  const workspaceId = value.scope === 'global' ? null : value.workspaceId;
  if (value.scope === 'workspace-local' && !validWorkspaceId(workspaceId)) throw new Error('Choose a valid workspace for this memory.');
  return { topic, content, scope: value.scope, workspaceId };
}

function parse(file) {
  const raw = readFileSync(file, 'utf8');
  const match = /^---\n([^\n]+)\n---\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error('Invalid memory file.');
  const metadata = JSON.parse(match[1]);
  const entry = { ...metadata, content: match[2].trimEnd() };
  if (!validId(entry.id) || !Number.isFinite(Date.parse(entry.createdAt)) || !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error('Invalid memory metadata.');
  validate(entry);
  return entry;
}

export function createMemoryStore(root) {
  const directory = path.join(root, 'memory');
  const fileFor = id => {
    if (!validId(id)) throw new Error('Invalid memory identifier.');
    return path.join(directory, `${id}.md`);
  };
  const list = (workspaceId, includeGlobal = true) => {
    if (workspaceId !== undefined && !validWorkspaceId(workspaceId)) throw new Error('Invalid workspace identifier.');
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.md$/i.test(name)).map(name => parse(path.join(directory, name)))
      .filter(entry => workspaceId === undefined || (entry.scope === 'global' ? includeGlobal : entry.workspaceId === workspaceId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };
  const save = (value, id) => {
    const fields = validate(value);
    const previous = id ? parse(fileFor(id)) : null;
    if (!previous && list().length >= 500) throw new Error('Memory limit reached (500 entries). Delete an old entry first.');
    const now = new Date().toISOString();
    const entry = { id: previous?.id || randomUUID(), ...fields, createdAt: previous?.createdAt || now, updatedAt: now };
    mkdirSync(directory, { recursive: true });
    const file = fileFor(entry.id);
    const temporary = `${file}.${process.pid}.tmp`;
    const { content, ...metadata } = entry;
    try {
      writeFileSync(temporary, `---\n${JSON.stringify(metadata)}\n---\n${content}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    } catch (error) {
      if (existsSync(temporary)) unlinkSync(temporary);
      throw error;
    }
    return entry;
  };
  const remove = id => {
    const file = fileFor(id);
    if (!existsSync(file)) throw new Error('Memory entry was not found.');
    unlinkSync(file);
    return { deleted: true };
  };
  const removeWorkspace = workspaceId => {
    if (!validWorkspaceId(workspaceId) || workspaceId === 'default') throw new Error('Invalid workspace identifier.');
    for (const entry of list(workspaceId, false)) remove(entry.id);
  };
  const search = (query, workspaceId, limit = 8) => {
    if (typeof query !== 'string' || Buffer.byteLength(query) > 4096) throw new Error('Invalid memory query.');
    if (!validWorkspaceId(workspaceId)) throw new Error('Invalid workspace identifier.');
    const requested = terms(query);
    if (!requested.length) return [];
    return list(workspaceId).map(entry => {
      const topic = terms(entry.topic);
      const content = terms(entry.content);
      const score = requested.reduce((total, term) => total + (topic.includes(term) ? 3 : content.includes(term) ? 1 : 0), 0);
      return { entry, score };
    }).filter(item => item.score).sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
      .slice(0, Math.min(Math.max(Number(limit) || 8, 1), 12)).map(item => item.entry);
  };
  return { list, save, remove, removeWorkspace, search };
}
