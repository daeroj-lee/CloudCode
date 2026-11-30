import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultOllamaRuntimeSettings, defaultOllamaServers, normalizeOllamaRuntimeSettings, normalizeOllamaServer, normalizeOllamaServers } from '../src/model-settings.js';

test('saved Ollama servers keep defaults and valid custom origins', () => {
  const result = normalizeOllamaServers([
    { name: 'Lab', url: 'https://ollama.example:11434/' },
    { name: 'Office', url: 'http://10.0.0.20:11434' },
    { name: 'Backup', url: 'http://10.0.0.30:11434' },
    { name: 'Duplicate', url: defaultOllamaServers[0].url }
  ]);
  assert.ok(result.some(server => server.name === 'Lab' && server.url === 'https://ollama.example:11434'));
  assert.ok(result.some(server => server.name === 'Office' && server.url === 'http://10.0.0.20:11434'));
  assert.ok(result.some(server => server.name === 'Backup' && server.url === 'http://10.0.0.30:11434'));
  assert.equal(result.filter(server => server.url === defaultOllamaServers[0].url).length, 1);
  assert.deepEqual(result.find(server => server.name === 'Lab'), { name: 'Lab', url: 'https://ollama.example:11434', ...defaultOllamaRuntimeSettings });
});

test('saved Ollama server validation rejects credentials and paths', () => {
  assert.deepEqual(normalizeOllamaServer({ name: 'Local', url: 'http://localhost:11434/' }), { name: 'Local', url: 'http://localhost:11434', ...defaultOllamaRuntimeSettings });
  assert.throws(() => normalizeOllamaServer({ name: '', url: 'http://localhost:11434' }), /server name/);
  assert.throws(() => normalizeOllamaServer({ name: 'Bad', url: 'http://user:pass@localhost:11434/api' }), /without credentials/);
});

test('Ollama runtime settings normalize safe defaults and validated overrides', () => {
  assert.deepEqual(normalizeOllamaRuntimeSettings({}), defaultOllamaRuntimeSettings);
  assert.deepEqual(normalizeOllamaRuntimeSettings({ keepAlive: false, contextWindow: 32768, gpuLayers: 999, maxAgentSteps: 20 }), {
    keepAlive: false, contextWindow: 32768, gpuLayers: 999, maxAgentSteps: 20
  });
  assert.deepEqual(normalizeOllamaRuntimeSettings({ gpuLayers: '' }), defaultOllamaRuntimeSettings);
  assert.throws(() => normalizeOllamaRuntimeSettings({ contextWindow: 0 }), /context window/);
  assert.throws(() => normalizeOllamaRuntimeSettings({ gpuLayers: 1000 }), /GPU layers/);
  assert.throws(() => normalizeOllamaRuntimeSettings({ maxAgentSteps: 21 }), /agent steps/);
  const customizedDefault = normalizeOllamaServers([{ name: 'Renamed default', url: defaultOllamaServers[0].url, contextWindow: 32768, gpuLayers: 999, maxAgentSteps: 18 }])[0];
  assert.equal(customizedDefault.name, defaultOllamaServers[0].name);
  assert.deepEqual(normalizeOllamaRuntimeSettings(customizedDefault), { keepAlive: true, contextWindow: 32768, gpuLayers: 999, maxAgentSteps: 18 });
});
