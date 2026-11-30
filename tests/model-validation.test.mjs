import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogCheck, modelSendBlockReason, ModelValidationCache, validateModelCatalog } from '../src/model-validation.js';

test('send blockers explain validation without treating editable input as disabled', () => {
  assert.match(modelSendBlockReason({ provider: 'autoroute', model: 'auto/smart' }), /has not passed/);
  assert.match(modelSendBlockReason({ provider: 'autoroute', model: 'auto/smart', loading: true }), /keep typing/);
  assert.match(modelSendBlockReason({ provider: 'autoroute', model: 'auto/smart', check: { status: 'chat-only' } }), /Plan Mode/);
  assert.equal(modelSendBlockReason({ provider: 'autoroute', model: 'auto/smart', check: { status: 'ready' } }), '');
  assert.equal(modelSendBlockReason({ provider: 'codex', model: 'codex' }), '');
});

test('model filtering hides 404 and confirmed unavailable models and isolates cached endpoints', () => {
  assert.equal(catalogCheck({ status: 'unavailable', httpStatus: 404 }).hidden, true);
  assert.equal(catalogCheck({ status: 'unavailable', httpStatus: 404, retryable: true }).status, 'unavailable');
  assert.equal(catalogCheck({ status: 'unavailable', httpStatus: 503, retryable: true }).hidden, false);
  assert.equal(catalogCheck({ status: 'unavailable', confirmedUnavailable: true }).hidden, true);
  assert.equal(catalogCheck({ status: 'unavailable', retryable: true }).status, 'retryable');
  const cache = new ModelValidationCache(); cache.set('Personal', 'model', { status: 'ready' });
  assert.equal(cache.get('Work', 'model'), null);
  cache.clear(); assert.equal(cache.get('Personal', 'model'), null);
  const expired = new ModelValidationCache(-1); expired.set('scope', 'model', {}); assert.equal(expired.get('scope', 'model'), null);
});

test('catalog checks selected model first, bounds concurrency, and preserves image-only models', async () => {
  const calls = [], results = []; let active = 0, maximum = 0;
  await validateModelCatalog({ models: ['a', 'b', 'selected', 'image'], selected: 'selected', signal: new AbortController().signal,
    capabilities: { image: { imageGeneration: true, textOutput: false } },
    validate: async model => { calls.push(model); maximum = Math.max(maximum, ++active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return { status: 'ready' }; },
    onResult: (model, result) => results.push({ model, ...result }) });
  assert.equal(calls[0], 'selected'); assert.ok(maximum <= 2); assert.equal(calls.includes('image'), false);
  assert.equal(results.find(value => value.model === 'image').status, 'image-only');
});

test('cancelled catalog checks cannot publish late results', async () => {
  const controller = new AbortController(), published = [];
  await assert.rejects(validateModelCatalog({ models: ['a'], selected: 'a', signal: controller.signal,
    validate: async () => { controller.abort(); return { status: 'ready' }; }, onResult: value => published.push(value) }), /abort/i);
  assert.deepEqual(published, []);
});
