import test from 'node:test';
import assert from 'node:assert/strict';
import { detectApiKeyProvider, normalizeCustomApiProvider } from '../desktop/api-keys.mjs';

test('detects supported OpenAI-compatible providers from API key prefixes', () => {
  assert.equal(detectApiKeyProvider('gsk_abcdefghijklmnopqrstuvwxyz').service, 'groq');
  assert.equal(detectApiKeyProvider('sk-or-v1-cloudcode_test_fixture_0ea5bf4258ec1ccb').service, 'openrouter');
  assert.equal(detectApiKeyProvider('nvapi-abcdefghijklmnopqrstuvwxyz').service, 'nvidia');
});

test('rejects unknown, short, and whitespace-containing API keys', () => {
  assert.throws(() => detectApiKeyProvider('sk-unknown-provider-key'), /could not identify/);
  assert.throws(() => detectApiKeyProvider('gsk_short'), /could not identify/);
  assert.throws(() => detectApiKeyProvider('gsk_abcdefghijklmnopqrst uvwxyz'), /without spaces/);
});

test('custom OpenAI-compatible providers accept keys without a prescribed prefix', () => {
  assert.deepEqual(normalizeCustomApiProvider({ name: 'Local proxy', baseUrl: 'http://127.0.0.1:8080/v1/', key: 'any custom key value' }), {
    name: 'Local proxy', baseUrl: 'http://127.0.0.1:8080/v1', key: 'any custom key value'
  });
  assert.throws(() => normalizeCustomApiProvider({ name: 'Bad', baseUrl: 'file:///tmp/api', key: 'anything' }), /HTTP or HTTPS/);
  assert.throws(() => normalizeCustomApiProvider({ name: 'Bad', baseUrl: 'https://user:pass@example.com/v1', key: 'anything' }), /without credentials/);
  assert.throws(() => normalizeCustomApiProvider({ name: 'Bad', baseUrl: 'https://example.com/v1', key: 'line\nbreak' }), /without line breaks/);
});
