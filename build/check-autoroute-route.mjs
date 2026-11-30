import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runProcess } from '../desktop/git-service.mjs';
import { AutorouteService } from '../desktop/autoroute-service.mjs';
import { deleteCustomFreeApiProvider, freeApiValidateAgentTool, setCustomFreeApiProvider } from '../server/free-api.mjs';

const userData = process.env.CLOUDCODE_USER_DATA || path.join(process.env.APPDATA || '', 'cloudcode-local-companion');
assert.ok(path.isAbsolute(userData), 'CloudCode user data could not be resolved.');
let storage = {};
try { storage = JSON.parse(await readFile(path.join(userData, 'workspace-storage.json'), 'utf8')); } catch { /* Default route applies. */ }
const model = process.env.CLOUDCODE_AUTOROUTE_MODEL || storage['cloudcode-autoroute-model'] || 'auto/coding:free';
const apiKey = `sk-cloudcode-${randomBytes(24).toString('hex')}`;
const autorouteRoot = path.join(userData, 'autoroute');
const isolatedRoot = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-autoroute-live-'));
const isolatedData = path.join(isolatedRoot, 'data');
const service = new AutorouteService({ dataRoot: autorouteRoot, dataDirectory: isolatedData, port: 20129, apiKey });
const isolatedService = `custom:${randomBytes(16).toString('hex')}`;
try {
  await mkdir(isolatedData);
  const destination = path.join(isolatedData, 'storage.sqlite');
  const pythonLookup = await runProcess('python', ['-c', 'import sys;print(sys.executable)']);
  const pythonExecutable = pythonLookup.stdout.trim();
  if (pythonLookup.code || !path.isAbsolute(pythonExecutable)) throw new Error('Autoroute snapshot requires an installed Python interpreter.');
  const snapshot = await runProcess(pythonExecutable, [fileURLToPath(new URL('./snapshot-autoroute.py', import.meta.url)), path.join(autorouteRoot, 'data', 'storage.sqlite'), destination]);
  if (snapshot.code) throw new Error(`Autoroute snapshot failed: ${snapshot.stderr.slice(0, 1000)}`);
  const metadata = JSON.parse(snapshot.stdout);
  assert.equal(createHash('sha256').update(await readFile(destination)).digest('hex'), metadata.sha256, 'Snapshot resolves to different file contents across readers.');
  const verifyScript = `const Database=require(process.argv[1]);const d=new Database(process.argv[2],{readonly:true,fileMustExist:true});try{console.log(JSON.stringify({integrity:d.pragma('integrity_check'),migrations:d.prepare('SELECT version,name FROM _omniroute_migrations ORDER BY version').all().map(r=>[r.version,r.name]),providers:d.prepare('SELECT id,provider FROM provider_connections ORDER BY id').all().map(r=>[r.id,r.provider])}));}finally{d.close()}`;
  const runtime = await service.resolveRuntime();
  const verified = await runProcess(runtime.executable, ['-e', verifyScript, path.join(autorouteRoot, 'runtime', 'node_modules', 'better-sqlite3'), destination]);
  if (verified.code) throw new Error(`Autoroute database compatibility failed: ${verified.stderr.slice(0, 1000)}`);
  const actual = JSON.parse(verified.stdout);
  assert.deepEqual(actual.integrity, [{ integrity_check: 'ok' }], 'Autoroute snapshot integrity failed.');
  assert.deepEqual(actual.migrations, metadata.migrations, 'Autoroute snapshot migration records differ.');
  assert.deepEqual(actual.providers, metadata.providers, 'Autoroute snapshot provider identities differ.');
  await cp(path.join(autorouteRoot, 'data', '.env'), path.join(isolatedData, '.env'));
  process.stdout.write(`Snapshot validated: ${actual.migrations.length} migrations, ${actual.providers.length} providers.\n`);
  let status;
  try { status = await service.start(); }
  catch (error) { throw new Error(`Isolated Autoroute startup failed: ${error.message}`, { cause: error }); }
  assert.equal(status.state, 'ready');
  setCustomFreeApiProvider(isolatedService, {
    name: 'Isolated Autoroute candidate probe',
    baseUrl: status.baseUrl,
    apiKey
  });
  const selectedRoute = model.startsWith('auto/') ? await service.routeModel(model, { probe: true }) : model;
  if (process.env.CLOUDCODE_AUTOROUTE_DIAGNOSTICS === '1' && model.startsWith('auto/')) {
    const plan = (await service.routing()).get(model);
    process.stdout.write(`Eligible connected targets: ${JSON.stringify(plan.models.map(target => ({ provider: target.providerId, model: target.model })))}\n`);
  }
  if (process.env.CLOUDCODE_AUTOROUTE_TEST_FALLBACK === '1') {
    assert.ok(model.startsWith('auto/'), 'Fallback exercise requires a managed route.');
    const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const catalog = await (await fetch(`${status.baseUrl.replace(/\/v1$/, '')}/api/combos`, { headers })).json();
    const combo = catalog.combos.find(item => item.name === selectedRoute);
    assert.ok(combo?.models?.length, 'Fallback fixture requires connected targets.');
    const badModel = { ...combo.models[0], model: 'cloudcode-missing-fallback-fixture' };
    const changed = await fetch(`${status.baseUrl.replace(/\/v1$/, '')}/api/combos/${encodeURIComponent(combo.id)}`, {
      method: 'PUT', headers, body: JSON.stringify({ ...combo, models: [badModel, ...combo.models] })
    });
    assert.equal(changed.ok, true, 'Could not prepare the isolated fallback fixture.');
  }
  const result = await freeApiValidateAgentTool({ service: isolatedService, model: selectedRoute });
  if (result.status !== 'ready') throw new Error(`${result.message}${result.detail ? `\n${result.detail}` : ''}`);
  process.stdout.write(`Autoroute ${model} passed the live agent-tool check.\n`);
  if (process.env.CLOUDCODE_AUTOROUTE_TEST_FALLBACK === '1') process.stdout.write('Isolated missing-model → connected-model fallback passed.\n');
} finally {
  deleteCustomFreeApiProvider(isolatedService);
  await service.stop();
  await rm(isolatedRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
