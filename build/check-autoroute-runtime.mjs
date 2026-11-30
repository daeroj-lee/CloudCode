import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dataRoot = process.env.CLOUDCODE_AUTOROUTE_CHECK_ROOT;
if (!dataRoot || !path.isAbsolute(dataRoot)) throw new Error('Set CLOUDCODE_AUTOROUTE_CHECK_ROOT to the Autoroute directory to check.');
const serviceFile = process.env.CLOUDCODE_AUTOROUTE_SERVICE_FILE;
const { AutorouteService } = await import(serviceFile ? pathToFileURL(serviceFile).href : '../desktop/autoroute-service.mjs');
const apiKey = `sk-cloudcode-${randomBytes(24).toString('hex')}`;
const service = new AutorouteService({ dataRoot, apiKey });
service.on('log', entry => {
  if (/Downloading|Installing|completed|ready|not supported|exited/i.test(entry.text)) process.stdout.write(`${entry.text}\n`);
});
try {
  const status = await service.start();
  assert.equal(status.state, 'ready');
  const response = await fetch(`${status.baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  const models = await response.json();
  assert.ok(models.data.some(model => model.id === 'auto/coding'));
  process.stdout.write(JSON.stringify({
    parentNode: process.versions.node,
    managedNode: status.runtimeVersion,
    state: status.state,
    version: status.version,
    authenticatedModels: true
  }) + '\n');
} finally {
  await service.stop();
}
