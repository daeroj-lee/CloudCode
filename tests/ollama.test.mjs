import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { listModels, chat, chatStream, ollamaRuntimeOptions, ollamaUrl } from '../server/ollama.mjs';
import { createCompanion } from '../server/app.mjs';

async function fixture(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}
test('Ollama URL rejects credentials, alternate protocols and arbitrary paths', () => {
  assert.equal(ollamaUrl('http://localhost:11434'), 'http://localhost:11434');
  for (const value of ['file:///etc/passwd', 'http://user:secret@localhost', 'http://localhost/api/delete', 'http://localhost?x=1', 'bad']) assert.throws(() => ollamaUrl(value));
});
test('Ollama runtime controls validate and map to native chat options', () => {
  assert.deepEqual(ollamaRuntimeOptions({}), {
    maxAgentSteps: 10,
    request: { keep_alive: '2m', options: { num_ctx: 8192 } }
  });
  assert.deepEqual(ollamaRuntimeOptions({ keepAlive: false, contextWindow: 32768, gpuLayers: 999, maxAgentSteps: 20 }), {
    maxAgentSteps: 20,
    request: { keep_alive: 0, options: { num_ctx: 32768, num_gpu: 999 } }
  });
  assert.throws(() => ollamaRuntimeOptions({ maxAgentSteps: 0 }), /agent steps/);
});
test('model discovery and chat use native Ollama endpoints; editor context is opt-in', async t => {
  const requests = [];
  const url = await fixture(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/tags' ? { models: [{ name: 'fixture:latest' }] } : { message: { content: 'Test reply' } }));
  });
  assert.deepEqual(await listModels({ url }), { models: ['fixture:latest'] });
  const body = { url, model: 'fixture:latest', messages: [{ role: 'user', content: 'Explain this' }] };
  assert.deepEqual(await chat(body), { content: 'Test reply' });
  assert.equal(requests[1].body.stream, false);
  assert.equal(requests[1].body.keep_alive, '2m');
  assert.deepEqual(requests[1].body.options, { num_ctx: 8192 });
  assert.equal(requests[1].body.messages.at(-1).content, 'Explain this');
  assert.equal(requests[1].url, '/api/chat');
  await chat({ ...body, context: { name: 'test.py', content: 'print(42)' } });
  assert.ok(requests[2].body.messages.at(-1).content.includes('print(42)'));
  assert.equal(requests[2].body.tools, undefined);
});
test('malformed histories are rejected without making requests', async () => {
  await assert.rejects(chat({ url: 'http://127.0.0.1:1', model: 'test', messages: [{ role: 'system', content: 'bad' }] }), /Choose a model/);
  await assert.rejects(chat({ url: 'http://127.0.0.1:1', model: 'test', messages: [{ role: 'user', content: 'x'.repeat(192 * 1024) }] }), /latest message.*exceed the model context limit/);
});
test('streaming chat separates think-tag reasoning from visible answer chunks', async t => {
  const url = await fixture(t, async (req, res) => {
    let request = ''; for await (const chunk of req) request += chunk;
    const payload = JSON.parse(request);
    assert.equal(payload.stream, true);
    assert.equal(payload.keep_alive, 0);
    assert.deepEqual(payload.options, { num_ctx: 4096, num_gpu: 999 });
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.write(JSON.stringify({ message: { content: '<thi' }, done: false }) + '\n');
    res.write(JSON.stringify({ message: { content: 'nk>private reasoning</think>Hello ' }, done: false }) + '\n');
    res.end(JSON.stringify({ message: { content: 'world' }, done: true, prompt_eval_count: 4, eval_count: 2 }) + '\n');
  });
  const events = [];
  const result = await chatStream({ url, model: 'fixture:latest', messages: [{ role: 'user', content: 'Hi' }], keepAlive: false, contextWindow: 4096, gpuLayers: 999 }, undefined, event => events.push(event));
  assert.deepEqual(result, { content: 'Hello world', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } });
  assert.equal(events.filter(event => event.type === 'reasoning').map(event => event.text).join(''), 'private reasoning');
  assert.equal(events.some(event => event.type === 'reasoning_end'), true);
  assert.equal(events.filter(event => event.type === 'content').map(event => event.text).join(''), 'Hello world');
});
test('Ollama streaming intercepts split text tool JSON and resumes with the result', async t => {
  let requestCount = 0;
  const calls = [];
  const url = await fixture(t, async (req, res) => {
    let request = ''; for await (const chunk of req) request += chunk;
    requestCount++;
    res.setHeader('Content-Type', 'application/x-ndjson');
    if (requestCount === 1) {
      res.write(JSON.stringify({ message: { content: '{"tool_' }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { content: 'call":{"name":"read_file","arguments":{"path":"README.md"}}}' }, done: true }) + '\n');
      return;
    }
    const payload = JSON.parse(request);
    assert.equal(payload.messages.at(-1).role, 'tool');
    res.end(JSON.stringify({ message: { content: 'Read complete.' }, done: true }) + '\n');
  });
  const agentTools = {
    definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    prompt: 'Use tools.', has: name => name === 'read_file',
    run: async (name, args) => { calls.push({ name, args }); return { status: 'completed', content: 'readme' }; }
  };
  const result = await chatStream({ url, model: 'fixture:latest', messages: [{ role: 'user', content: 'Read it' }], agentTools }, undefined, () => {});
  assert.equal(result.content, 'Read complete.');
  assert.deepEqual(calls, [{ name: 'read_file', args: { path: 'README.md' } }]);
  assert.equal(requestCount, 2);
});
test('Ollama stops repeated tool calls at the configured agent-step limit', async () => {
  let requests = 0;
  const agentTools = {
    definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    prompt: 'Use tools.', has: name => name === 'read_file',
    run: async () => ({ status: 'completed', content: 'still working' })
  };
  const fakeFetch = async () => {
    requests++;
    return new Response(JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }] } }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  };
  await assert.rejects(chat({ url: 'http://127.0.0.1:11434', model: 'fixture', messages: [{ role: 'user', content: 'Keep reading' }], agentTools, maxAgentSteps: 2 }, undefined, fakeFetch), /2-step agent limit/);
  assert.equal(requests, 2);
});
test('upstream errors and invalid JSON are actionable', async t => {
  const missing = await fixture(t, (_req, res) => { res.writeHead(404); res.end(JSON.stringify({ error: 'model is not installed' })); });
  await assert.rejects(chat({ url: missing, model: 'absent', messages: [{ role: 'user', content: 'Hi' }] }), /model is not installed/);
  const invalid = await fixture(t, (_req, res) => res.end('<html>not ollama</html>'));
  await assert.rejects(listModels({ url: invalid }), /valid Ollama JSON/);
});
test('Ollama routes require launch token and same-origin JSON', async t => {
  const { server } = createCompanion({ token: 'test-token' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(origin + '/api/ollama/models', { method: 'POST' })).status, 401);
  assert.equal((await fetch(origin + '/api/ollama/models', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const url = await fixture(t, (_req, res) => res.end(JSON.stringify({ models: [] })));
  const result = await fetch(origin + '/api/ollama/models', { method: 'POST', headers: { Authorization: 'Bearer test-token', Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  assert.deepEqual(await result.json(), { models: [] });
});
