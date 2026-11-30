import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore } from '../desktop/memory-store.mjs';
import { memoryPrompt, memoryToolDefinitions, runMemoryTool } from '../server/memory-tools.mjs';
import { freeApiChat } from '../server/free-api.mjs';
import { chatStream } from '../server/ollama.mjs';
import { createCompanion } from '../server/app.mjs';
import http from 'node:http';
import { once } from 'node:events';

test('memory entries persist as scoped Markdown and can be edited and removed', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-memory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createMemoryStore(root);
  const local = store.save({ topic: 'SSH workspace', content: 'Project runs on mini.', scope: 'workspace-local', workspaceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
  const global = store.save({ topic: 'Editor preference', content: 'Use compact panels.', scope: 'global', workspaceId: null });
  assert.match(readFileSync(path.join(root, 'memory', `${local.id}.md`), 'utf8'), /Project runs on mini/);
  assert.deepEqual(store.list('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb').map(item => item.id), [global.id]);
  assert.equal(store.search('mini project', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')[0].id, local.id);
  assert.equal(store.search('mini project', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb').length, 0);
  assert.equal(store.save({ ...local, content: 'Project uses a verified mini host.' }, local.id).createdAt, local.createdAt);
  assert.match(memoryPrompt(store.list('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')), /Project Memory & Context/);
  store.removeWorkspace('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.deepEqual(store.list().map(item => item.id), [global.id]);
  store.remove(global.id);
  assert.equal(store.list().length, 0);
});

test('memory tools enforce workspace scope and reject invalid records', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-memory-tool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createMemoryStore(root);
  assert.deepEqual(memoryToolDefinitions.map(tool => tool.function.name), ['search_memory', 'store_memory']);
  runMemoryTool(store, 'default', 'store_memory', { topic: 'Build', content: 'Use pnpm build.', scope: 'workspace-local' });
  assert.equal(runMemoryTool(store, 'default', 'search_memory', { query: 'pnpm' }).length, 1);
  assert.throws(() => runMemoryTool(store, '../escape', 'search_memory', { query: 'pnpm' }));
  assert.throws(() => runMemoryTool(store, 'default', 'store_memory', { topic: '', content: 'x', scope: 'global' }));
  assert.throws(() => store.save({ topic: 'x', content: 'y', scope: 'workspace-local', workspaceId: '../escape' }));
});

test('OpenAI-compatible models can search memory before replying', async () => {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const message = requests.length === 1
      ? { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'search_memory', arguments: '{"query":"pnpm"}' } }] }
      : { content: 'Use pnpm build.' };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
  };
  const result = await freeApiChat({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'How do I build?' }], memoryTools: {
    definitions: memoryToolDefinitions, run: (name, args) => ({ name, args, results: ['Use pnpm build.'] })
  } }, undefined, fetchImpl, { GROQ_API_KEY: 'fixture' });
  assert.equal(result.content, 'Use pnpm build.');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].tools[0].function.name, 'search_memory');
  assert.equal(requests[1].messages.at(-1).role, 'tool');
});

test('Ollama streaming model can store memory then complete its reply', async t => {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    count++;
    res.setHeader('Content-Type', 'application/x-ndjson');
    if (count === 1) {
      assert.equal(payload.tools[1].function.name, 'store_memory');
      res.end(JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'store_memory', arguments: { topic: 'Build', content: 'Use pnpm.', scope: 'workspace-local' } } }] }, done: true }) + '\n');
    } else {
      assert.equal(payload.messages.at(-1).role, 'tool');
      res.end(JSON.stringify({ message: { content: 'Saved.' }, done: true }) + '\n');
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const calls = [];
  const events = [];
  const result = await chatStream({ url: `http://127.0.0.1:${server.address().port}`, model: 'fixture', messages: [{ role: 'user', content: 'Remember pnpm.' }], memoryTools: {
    definitions: memoryToolDefinitions, run: (name, args) => { calls.push({ name, args }); return { saved: true }; }
  } }, undefined, event => events.push(event));
  assert.equal(result.content, 'Saved.');
  assert.equal(count, 2);
  assert.equal(calls[0].name, 'store_memory');
  assert.equal(events.some(event => event.type === 'status' && event.text.includes('saved')), true);
});

test('authenticated companion scopes memory CRUD and injects relevant notes into Ollama', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-memory-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createMemoryStore(root);
  store.save({ topic: 'Build command', content: 'Use pnpm build.', scope: 'workspace-local', workspaceId: 'default' });
  const ollama = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    assert.match(payload.messages[0].content, /pnpm build/);
    res.end(JSON.stringify({ message: { content: 'Ready.' } }));
  });
  ollama.listen(0, '127.0.0.1'); await once(ollama, 'listening');
  t.after(() => { ollama.close(); ollama.closeAllConnections(); });
  const { server } = createCompanion({ token: 'memory-test-token', memory: store });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer memory-test-token', Origin: origin, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${origin}/api/memory/list?workspaceId=default`)).status, 401);
  const list = await fetch(`${origin}/api/memory/list?workspaceId=default`, { headers });
  assert.equal((await list.json()).entries.length, 1);
  const chat = await fetch(`${origin}/api/ollama/chat`, { method: 'POST', headers, body: JSON.stringify({
    url: `http://127.0.0.1:${ollama.address().port}`, model: 'fixture', workspaceId: 'default', messages: [{ role: 'user', content: 'Which build command?' }]
  }) });
  assert.equal((await chat.json()).content, 'Ready.');
});
