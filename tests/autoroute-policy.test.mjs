import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connectionModels, connectedRoutePlan } from '../desktop/autoroute-policy.mjs';
import { AutorouteService } from '../desktop/autoroute-service.mjs';

test('managed routes pin connected accounts, interleave fallback, and preserve free/offline/vision restrictions', () => {
  const items = [
    ...connectionModels({ provider: 'groq', id: 'groq-account' }, { models: [{ id: 'openai/gpt-oss-120b' }, { id: 'openai/gpt-oss-20b' }, { id: 'groq/compound' }, { id: 'whisper-large' }] }),
    ...connectionModels({ provider: 'nvidia', id: 'nv-account' }, { models: [{ id: 'qwen-coder', supportsVision: true }, { id: 'no-tools', supportsTools: false }] }),
    ...connectionModels({ provider: 'ollama-local', id: 'local-account' }, { models: ['llama3.1:8b'] })
  ];
  const smart = connectedRoutePlan('auto/smart', items);
  assert.deepEqual(smart.models.slice(0, 3).map(item => item.provider), ['groq', 'nvidia', 'ollama-local']);
  assert.ok(smart.models.every(item => item.allowedConnectionIds[0] === item.connectionId));
  assert.equal(smart.models.some(item => /compound|whisper|no-tools/.test(item.model)), false);
  assert.deepEqual(connectedRoutePlan('auto/offline', items).models.map(item => item.provider), ['ollama-local']);
  assert.deepEqual(connectedRoutePlan('auto/coding:free', items).models.map(item => item.provider), ['ollama-local']);
  assert.deepEqual(connectedRoutePlan('auto/vision', items).models.map(item => item.provider), ['nvidia']);
  assert.equal(connectedRoutePlan('auto/smart', []).models.length, 0);
  assert.throws(() => connectedRoutePlan('auto/unknown', items), /supported/);
});

test('managed routing excludes failed and inactive connections and repairs only matching saved credentials', async () => {
  const connections = [
    { id: 'groq-id', provider: 'groq', name: 'CloudCode Groq', isActive: true },
    { id: 'disabled-id', provider: 'nvidia', isActive: false },
    { id: 'broken-id', provider: 'openai', name: 'Other account', isActive: true }
  ];
  const calls = [];
  let repaired = false;
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const service = new AutorouteService({ dataRoot: '/unused', apiKey: 'sk-cloudcode-' + randomBytes(32).toString('hex'),
    getProviderRecords: () => [{ service: 'groq', name: 'Groq', key: 'saved-key-not-for-renderer' }],
    fetchImpl: async (url, options) => {
      const endpoint = new URL(url).pathname; calls.push({ endpoint, method: options.method || 'GET', body: options.body });
      if (endpoint === '/api/monitoring/health') return json({ version: 'fixture' });
      if (endpoint === '/api/providers') return json({ connections });
      if (endpoint === '/api/providers/groq-id' && options.method === 'PUT') { repaired = true; return json({}); }
      if (endpoint === '/api/providers/groq-id/models') return repaired ? json({ models: [{ id: 'gpt-oss-20b' }] }) : json({ error: { message: 'Stored credential cannot be decrypted' } }, 424);
      if (endpoint === '/api/providers/broken-id/models') return json({ error: { message: 'Stored credential cannot be decrypted' } }, 424);
      if (endpoint === '/api/combos') return options.method === 'POST' ? json({ id: 'new-combo' }) : json({ combos: [] });
      throw new Error(`Unexpected fixture URL ${endpoint}`);
    } });
  assert.equal(await service.routeModel('auto/smart'), 'cloudcode-smart');
  assert.equal(await service.routeModel('auto/smart', { probe: true }), 'cloudcode-smart-probe');
  const plans = calls.filter(call => call.endpoint === '/api/combos' && call.method === 'POST').map(call => JSON.parse(call.body));
  assert.ok(plans.length > 0);
  assert.ok(plans.every(plan => plan.strategy === 'priority' && plan.models.every(model => model.connectionId === 'groq-id')));
  assert.ok(plans.find(plan => plan.name === 'cloudcode-smart-probe').config.responseValidation);
  assert.equal(calls.some(call => call.endpoint === '/api/providers/broken-id' && call.method === 'PUT'), false);
  assert.equal(calls.some(call => call.endpoint.includes('disabled-id')), false);
  assert.equal(JSON.stringify(service.snapshot()).includes('saved-key-not-for-renderer'), false);
  await assert.rejects(service.routeModel('auto/offline'), /No eligible connected models/);
});
