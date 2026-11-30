import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createCompanion } from '../server/app.mjs';
import { deleteCustomFreeApiProvider, setCustomFreeApiProvider } from '../server/free-api.mjs';

async function setup(t, options = {}) {
  const calls = [];
  const app = createCompanion({ token: 'test-secret', discover: async () => ({ aliases: ['fixture'], warnings: [] }),
    run: async (...args) => { calls.push(args); return { code: 0, stdout: 'CLOUDCODE_CONNECTED\n', stderr: '', stopped: false }; }, ...options });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const request = (route, body, headers = {}) => fetch(origin + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer test-secret', ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { calls, request, origin };
}
test('host listing exposes only aliases and performs no SSH; defaults deny connections', async t => {
  const { calls, request } = await setup(t);
  const result = await (await request('/api/hosts')).json();
  assert.deepEqual(result.hosts, [{ id: 'fixture', name: 'fixture', enabled: false }]);
  assert.equal((await request('/api/check', { alias: 'fixture', confirm: 'fixture' })).status, 403);
  assert.equal(calls.length, 0);
});

test('Autoroute catalogs use the managed connected-provider service and remain blocked in local-only mode', async t => {
  let calls = 0;
  const autoroute = { routeModels: async () => { calls++; return { models: ['auto/smart'], service: 'autoroute', modelCapabilities: {} }; } };
  const normal = await setup(t, { autoroute });
  assert.deepEqual((await (await normal.request('/api/autoroute/models', {})).json()).models, ['auto/smart']);
  const privateApp = await setup(t, { autoroute, privacyMode: true });
  assert.equal((await privateApp.request('/api/autoroute/models', {})).status, 403);
  assert.equal(calls, 1);
});
test('rejects missing tokens, cross-origin requests, forged Host, wrong content type and missing Origin', async t => {
  const { request, calls, origin } = await setup(t, { allowed: ['fixture'] });
  assert.equal((await request('/api/hosts', undefined, { Authorization: '' })).status, 401);
  assert.equal((await request('/api/hosts', undefined, { Origin: 'https://evil.example' })).status, 403);
  const forgedStatus = await new Promise((resolve, reject) => {
    http.get(origin + '/api/hosts', { headers: { Host: 'evil.example', Authorization: 'Bearer test-secret' } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(forgedStatus, 403);
  assert.equal((await request('/api/check', {}, { 'Content-Type': 'text/plain' })).status, 403);
  assert.equal((await request('/api/check', {}, { Origin: '' })).status, 403);
  assert.equal(calls.length, 0);
});
test('only approved discovered aliases can execute; source is passed separately', async t => {
  const { request, calls } = await setup(t, { allowed: ['fixture', 'removed'] });
  assert.equal((await request('/api/check', { alias: 'fixture' })).status, 400);
  assert.equal((await request('/api/check', { alias: 'removed', confirm: 'removed' })).status, 404);
  assert.equal((await request('/api/execute', { alias: 'fixture', confirm: 'fixture', language: 'shell', source: 'bad' })).status, 400);
  const result = await (await request('/api/check', { alias: 'fixture', confirm: 'fixture' })).json();
  assert.equal(result.verified, true);
  const source = 'console.log("$(not-a-shell-command)")';
  assert.equal((await request('/api/execute', { alias: 'fixture', confirm: 'fixture', language: 'javascript', source })).status, 200);
  assert.deepEqual(calls, [['fixture', undefined, ''], ['fixture', 'javascript', source]]);
});
test('oversized sources and unknown endpoints are rejected', async t => {
  const { request, calls } = await setup(t, { allowed: ['fixture'] });
  assert.equal((await request('/api/execute', { alias: 'fixture', confirm: 'fixture', language: 'python', source: 'x'.repeat(65537) })).status, 400);
  assert.equal((await request('/api/keys')).status, 404);
  assert.equal((await request('/server/index.mjs')).status, 404);
  assert.equal(calls.length, 0);
});
test('built React UI and assets are served with browser isolation headers', async t => {
  const { request } = await setup(t);
  const response = await request('/');
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  const html = await response.text();
  const asset = html.match(/src="([^\"]+\.js)"/)[1];
  assert.equal((await request(asset)).status, 200);
});
test('persistent SSH routes require explicit confirmation and report connection state', async t => {
  const active = new Set();
  const connections = {
    status: () => [...active],
    connect: async alias => { active.add(alias); return { alias, connected: true, reused: false }; },
    disconnect: alias => { active.delete(alias); return { alias, connected: false }; },
    closeAll: () => active.clear()
  };
  const { request } = await setup(t, { allowed: ['fixture'], connections });
  assert.deepEqual(await (await request('/api/connections')).json(), { hosts: [] });
  assert.equal((await request('/api/connect', { alias: 'fixture' })).status, 400);
  assert.deepEqual(await (await request('/api/connect', { alias: 'fixture', confirm: 'fixture' })).json(), { alias: 'fixture', connected: true, reused: false });
  assert.deepEqual(await (await request('/api/connections')).json(), { hosts: ['fixture'] });
  assert.deepEqual(await (await request('/api/disconnect', { alias: 'fixture', confirm: 'fixture' })).json(), { alias: 'fixture', connected: false });
});

test('cloud requests receive both a mentioned agent profile and the doublecheck skill', async t => {
  let payload;
  const provider = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    payload = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'Verified.' } }] }));
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const service = 'custom:12345678-abcd';
  setCustomFreeApiProvider(service, { name: 'Fixture', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: '' });
  t.after(() => deleteCustomFreeApiProvider(service));
  const { request } = await setup(t, { contextSettings: () => ({ agents: ['agency-code-reviewer'] }) });
  const response = await request('/api/freeapi/chat', { service, model: 'fixture',
    messages: [{ role: 'user', content: '@agent-code-reviewer @doublecheck inspect this change' }] });
  assert.equal(response.status, 200);
  assert.equal(payload.messages.at(-1).content, 'inspect this change');
  assert.match(payload.messages[0].content, /# Selected Agent Profile/);
  assert.match(payload.messages[0].content, /# Double-check completion gate/);
});

test('every provider request can receive the shared hybrid web tool catalog', async t => {
  let payload;
  const provider = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    payload = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'Ready.' } }] }));
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const service = 'custom:87654321-abcd';
  setCustomFreeApiProvider(service, { name: 'Fixture', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: '' });
  t.after(() => deleteCustomFreeApiProvider(service));
  const { request } = await setup(t);
  const response = await request('/api/freeapi/chat', { service, model: 'fixture', windowId: 42,
    messages: [{ role: 'user', content: 'Find the documentation.' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(payload.tools.map(item => item.function.name).filter(name => ['search_web', 'read_url', 'browse_page'].includes(name)), ['search_web', 'read_url', 'browse_page']);
  const status = await request('/api/tools/web/status');
  assert.equal(status.status, 200);
  assert.equal((await status.json()).nativeReader.available, true);
});

test('task chat requests bind tools to the backend-selected workspace and settle the lifecycle', async t => {
  const provider = http.createServer(async (req, res) => { for await (const _chunk of req) { /* Consume request. */ } res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'Task finished.' } }] })); });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const service = 'custom:abcd1234-aaaa';
  setCustomFreeApiProvider(service, { name: 'Task Fixture', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: '' });
  t.after(() => deleteCustomFreeApiProvider(service));
  const bound = [], lifecycle = [];
  const { request } = await setup(t, {
    taskExecution: {
      resolve: body => { assert.equal(body.requestProvider, 'freeapi'); return { taskId: 'backend-task', toolWorkspaceId: 'backend-worktree' }; },
      guard: (_body, bundle) => bundle,
      begin: async body => { assert.equal(body.taskId, 'backend-task'); lifecycle.push('begin'); return error => lifecycle.push(error ? 'failed' : 'finished'); }
    },
    agentTools: { toolBundle: (_window, workspaceId) => { bound.push(workspaceId); return null; } }
  });
  const response = await request('/api/freeapi/chat', { windowId: 42, workspaceId: 'workspace', chatId: 'chat', taskId: 'forged-task', toolWorkspaceId: 'forged-path', service, model: 'fixture', messages: [{ role: 'user', content: 'Inspect the task.' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(bound, ['backend-worktree']);
  assert.deepEqual(lifecycle, ['begin', 'finished']);
});


test('provider resources are held through a request and released on failures without starting in privacy mode', async t => {
  let acquired = 0, released = 0;
  const options = { autoroute: { routeModels: async () => { assert.equal(acquired - released, 1); return { models: ['auto/smart'] }; } }, acquireResources: async () => { acquired++; return () => { released++; }; } };
  const { request } = await setup(t, options);
  assert.equal((await request('/api/autoroute/models', {})).status, 200);
  assert.equal(acquired, 1); assert.equal(released, 1);
  assert.equal((await request('/api/ollama/chat', { model: '' })).status, 400);
  assert.equal(acquired, 2); assert.equal(released, 2);
  const privateApp = await setup(t, { ...options, privacyMode: true });
  assert.equal((await privateApp.request('/api/autoroute/models', {})).status, 403);
  assert.equal(acquired, 2);
});
