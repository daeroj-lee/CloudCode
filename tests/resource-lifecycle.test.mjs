import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceLifecycle } from '../desktop/service-lifecycle.mjs';
import { OllamaModelLifecycle } from '../server/ollama-lifecycle.mjs';
import { appendTerminalLines } from '../src/workspace-settings.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('service startups deduplicate and active leases protect jobs and approvals from idle shutdown', async () => {
  let starts = 0, stops = 0;
  const gate = deferred();
  const manager = new ServiceLifecycle({ idleMs: 15 }).register('fixture', { start: async () => { starts++; await gate.promise; }, stop: async () => { stops++; } });
  const first = manager.acquire('fixture'), second = manager.acquire('fixture');
  gate.resolve(); const [releaseFirst, releaseSecond] = await Promise.all([first, second]);
  assert.equal(starts, 1);
  releaseFirst(); await delay(35); assert.equal(stops, 0);
  releaseSecond(); releaseSecond(); await delay(35); assert.equal(stops, 1);
  await manager.use('fixture', async () => {}); assert.equal(starts, 2);
  await manager.close(); assert.equal(stops, 2);
});

test('a request arriving during idle shutdown waits then starts exactly one replacement', async () => {
  const gate = deferred(); let starts = 0, stops = 0;
  const manager = new ServiceLifecycle({ idleMs: 10000 }).register('fixture', { start: async () => { starts++; }, stop: async () => { stops++; await gate.promise; } });
  (await manager.acquire('fixture'))();
  const stopping = manager.stopIdle('fixture');
  const first = manager.acquire('fixture'), second = manager.acquire('fixture');
  gate.resolve(); await stopping;
  const releases = await Promise.all([first, second]);
  assert.equal(starts, 2); assert.equal(stops, 1);
  releases.forEach(release => release()); await manager.close();
});

test('startup failure and cancellation release usage; shutdown rejects new work', async () => {
  let fail = true;
  const manager = new ServiceLifecycle().register('fixture', { start: async () => { if (fail) throw new Error('failed'); }, stop: async () => {} });
  assert.equal(manager.idleMs, 300000);
  await assert.rejects(manager.acquire('fixture'), /failed/);
  assert.equal(manager.services.get('fixture').users, 0);
  fail = false;
  const controller = new AbortController(); controller.abort();
  await assert.rejects(manager.acquire('fixture', controller.signal));
  await manager.use('fixture', async () => {});
  await manager.close(); await assert.rejects(manager.acquire('fixture'), /unavailable/);
});

test('Ollama idle unloading affects owned models only and waits for all requests', async () => {
  const unloaded = [];
  const models = new OllamaModelLifecycle({ idleMs: 15, ownsServer: url => url === 'owned', unload: async (url, model) => unloaded.push([url, model]) });
  const gate = deferred();
  const active = models.use('owned', 'model', () => gate.promise);
  await models.use('owned', 'model', async () => {});
  await models.use('shared', 'model', async () => {});
  await delay(35); assert.deepEqual(unloaded, []);
  gate.resolve(); await active; await delay(35);
  assert.deepEqual(unloaded, [['owned', 'model']]);
  assert.equal(models.models.size, 0);
});

test('terminal renderer bounds huge UTF-8 lines and retains recent output', () => {
  const result = appendTerminalLines([], ['old', '漢'.repeat(500000), 'latest']);
  assert.ok(Buffer.byteLength(result.join('\n')) <= 1024 * 1024);
  assert.match(result[0], /omitted/); assert.equal(result.at(-1), 'latest');
  const lines = appendTerminalLines([], Array.from({ length: 10000 }, (_, i) => String(i)));
  assert.ok(lines.length <= 5000); assert.equal(lines.at(-1), '9999');
});
