import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createCompanion } from '../server/app.mjs';

test('only one SSH operation runs at once even across asynchronous discovery', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const { server } = createCompanion({ allowed: ['fixture'], token: 'secret',
    discover: async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { aliases: ['fixture'], warnings: [] }; },
    run: async () => { calls++; await pending; return { code: 0, stdout: 'CLOUDCODE_CONNECTED', stderr: '', stopped: false }; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { release(); server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = () => fetch(origin + '/api/check', { method: 'POST', headers: {
    Origin: origin, Authorization: 'Bearer secret', 'Content-Type': 'application/json'
  }, body: JSON.stringify({ alias: 'fixture', confirm: 'fixture' }) });
  const first = request(), second = request();
  const early = await Promise.race([first, second]);
  assert.equal(early.status, 409);
  release();
  assert.deepEqual((await Promise.all([first, second])).map(r => r.status).sort(), [200, 409]);
  assert.equal(calls, 1);
});
