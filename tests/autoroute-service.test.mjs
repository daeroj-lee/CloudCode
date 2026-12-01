import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AutorouteService } from '../desktop/autoroute-service.mjs';

function stream() {
  const value = new EventEmitter();
  value.setEncoding = () => {};
  return value;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

test('managed Autoroute starts on loopback without a shell and never exposes its key', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-autoroute-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedCli = path.join(root, 'runtime', 'node_modules', 'omniroute', 'bin', 'omniroute.mjs');
  await mkdir(path.dirname(managedCli), { recursive: true });
  await writeFile(managedCli, '');
  const calls = [];
  const child = new EventEmitter();
  child.pid = 43210;
  child.stdout = stream();
  child.stderr = stream();
  const spawnImpl = (executable, args, options) => {
    calls.push({ executable, args, options });
    if (executable === 'taskkill.exe') {
      const killer = new EventEmitter();
      queueMicrotask(() => killer.emit('close', 0));
      return killer;
    }
    return child;
  };
  let healthAttempts = 0;
  const fetchImpl = async url => {
    if (url.endsWith('/api/monitoring/health')) {
      healthAttempts++;
      if (healthAttempts === 1) throw new Error('not started');
      return json({ version: '3.8.52' });
    }
    if (url.endsWith('/api/providers')) return json({ connections: [
      { id: 'local', provider: 'ollama', name: 'Local', isActive: true, testStatus: 'active' },
      { id: 'disabled', provider: 'groq', name: 'Disabled', isActive: false, testStatus: 'active' },
      { id: 'failed', provider: 'openrouter', name: 'Failed', isActive: true, testStatus: 'error' }
    ] });
    throw new Error(`Unexpected URL ${url}`);
  };
  const apiKey = 'sk-cloudcode-' + randomBytes(32).toString('hex');
  const runtimeExecutable = path.join(root, 'node-runtime', 'node-v24.19.0-win-arm64', 'node.exe');
  const service = new AutorouteService({ dataRoot: root, apiKey, fetchImpl, spawnImpl, resourcesPath: '',
    env: { ELECTRON_RUN_AS_NODE: '1', Path: 'C:\\Windows' },
    runtimeResolver: async () => ({ executable: runtimeExecutable }) });
  const status = await service.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.providerCount, 3);
  assert.equal(status.activeProviderCount, 1);
  assert.deepEqual(status.providers.map(provider => ({ name: provider.name, active: provider.active })), [
    { name: 'Local', active: true },
    { name: 'Disabled', active: false },
    { name: 'Failed', active: false }
  ]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].executable, runtimeExecutable);
  assert.notEqual(calls[0].executable, process.execPath);
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.ok(calls[0].options.env.Path.startsWith(path.dirname(runtimeExecutable)));
  assert.equal(calls[0].options.env.OMNIROUTE_SERVER_HOST, '127.0.0.1');
  assert.equal(calls[0].options.env.REQUIRE_API_KEY, 'true');
  assert.equal(calls[0].options.env.OMNIROUTE_API_KEY, apiKey);
  assert.equal(JSON.stringify(status).includes(apiKey), false);
  await service.stop();
  if (process.platform === 'win32') assert.deepEqual(calls[1].args, ['/PID', '43210', '/T', '/F']);
});

test('startup failure preserves the child diagnostic and reports it to the settings bridge', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-autoroute-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'runtime', 'node_modules', 'omniroute', 'bin', 'omniroute.mjs');
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, '');
  const child = new EventEmitter();
  child.stdout = stream();
  child.stderr = stream();
  const apiKey = 'sk-cloudcode-' + randomBytes(32).toString('hex');
  const states = [];
  const service = new AutorouteService({ dataRoot: root, apiKey, resourcesPath: '',
    fetchImpl: async () => { throw new Error('not listening'); },
    runtimeResolver: async () => ({ executable: 'managed-node.exe' }),
    spawnImpl: () => {
      queueMicrotask(() => {
        child.stderr.emit('data', `Unsupported runtime. Diagnostic key ${apiKey}`);
        child.emit('exit', 1);
      });
      return child;
    }
  });
  service.on('status', state => states.push(state));
  await assert.rejects(service.start(), /Unsupported runtime/);
  const status = await service.status();
  assert.equal(status.state, 'error');
  assert.match(status.error, /Unsupported runtime/);
  assert.equal(JSON.stringify(status).includes(apiKey), false);
  assert.equal(states.at(-1).state, 'error');
  assert.match(states.at(-1).error, /Unsupported runtime/);
});

test('isolated validation can use a separate loopback port and copied data directory', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-autoroute-port-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'runtime', 'node_modules', 'omniroute', 'bin', 'omniroute.mjs');
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, '');
  const child = new EventEmitter(); child.pid = 321; child.stdout = stream(); child.stderr = stream();
  const calls = [];
  let health = 0;
  const dataDirectory = path.join(root, 'isolated-data');
  const service = new AutorouteService({ dataRoot: root, dataDirectory, port: 20129,
    apiKey: 'sk-cloudcode-' + randomBytes(32).toString('hex'), runtimeResolver: async () => ({ executable: 'managed-node.exe' }),
    spawnImpl: (executable, args, options) => {
      calls.push({ executable, args, options });
      if (executable === 'taskkill.exe') { const killer = new EventEmitter(); queueMicrotask(() => killer.emit('close', 0)); return killer; }
      return child;
    },
    fetchImpl: async url => {
      if (url.endsWith('/api/monitoring/health')) { if (!health++) throw new Error('starting'); return json({ version: '3.8.52' }); }
      return json([]);
    } });
  const status = await service.start();
  assert.equal(status.baseUrl, 'http://127.0.0.1:20129/v1');
  assert.ok(calls[0].args.includes('20129'));
  assert.equal(calls[0].options.env.DATA_DIR, dataDirectory);
  assert.equal(calls[0].options.env.PORT, '20129');
  await service.stop();
});

