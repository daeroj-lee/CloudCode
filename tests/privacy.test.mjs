import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompanion } from '../server/app.mjs';

async function running() {
  const instance = createCompanion({ privacyMode: true, token: 'test-token' });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  return instance;
}

test('privacy mode blocks external providers and remote Ollama before network access', async () => {
  const instance = await running();
  const origin = `http://127.0.0.1:${instance.server.address().port}`;
  const post = (path, body) => fetch(origin + path, { method: 'POST', headers: { Authorization: 'Bearer test-token', Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const external = await post('/api/freeapi/models', { service: 'groq' });
    assert.equal(external.status, 403);
    assert.match((await external.json()).error, /blocks external/i);
    const remote = await post('/api/ollama/models', { url: 'http://100.64.0.2:11434' });
    assert.equal(remote.status, 403);
    assert.match((await remote.json()).error, /only Ollama on this PC/i);
    const status = await fetch(origin + '/api/privacy', { headers: { Authorization: 'Bearer test-token' } });
    assert.deepEqual(await status.json(), { enabled: true, networkPolicy: 'loopback-only', externalProvidersBlocked: true });
    const changed = await post('/api/privacy', { enabled: false });
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { enabled: false, networkPolicy: 'connected', externalProvidersBlocked: false });
  } finally { await new Promise(resolve => instance.server.close(resolve)); }
});
