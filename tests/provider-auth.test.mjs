import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderAuthManager, parseCodexDeviceAuth, parseAntigravityAuth, shouldSelectAntigravityOAuth, validAuthUrl, confirmedSession } from '../desktop/provider-auth.mjs';
import { detectApiKeyProvider, normalizeCustomApiProvider } from '../desktop/api-keys.mjs';
test('auth parser accepts official links and rejects lookalike domains', () => {
  assert.deepEqual(parseCodexDeviceAuth('https://auth.openai.com/device\nABCD-1234'), { url: 'https://auth.openai.com/device', code: 'ABCD-1234' });
  assert.equal(parseAntigravityAuth('https://accounts.google.com/o/oauth2/auth?state=sample').needsCode, true);
  assert.equal(validAuthUrl('antigravity', 'https://accounts.google.com.evil.example/auth'), false);
  assert.equal(validAuthUrl('codex', 'https://evil.example/?auth.openai.com'), false);
  assert.equal(validAuthUrl('codex', 'https://user:pass@auth.openai.com/device'), false);
  assert.equal(validAuthUrl('antigravity', 'https://accounts.google.com/o/oauth2/auth?client_id=one&client_id=two'), false);
  const googleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=one&response_type=code&state=two';
  const wrappedVisibleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=one\n&response_type=code&state=two';
  const linkedOutput = `\x1b]8;;${googleUrl}\x1b\\${wrappedVisibleUrl}\x1b]8;;\x1b\\`;
  assert.deepEqual(parseAntigravityAuth(linkedOutput), { url: googleUrl, needsCode: true });
  assert.equal(shouldSelectAntigravityOAuth('Select login method:\n> 1. Google OAuth\n2. Use a Google Cloud project'), true);
  assert.equal(shouldSelectAntigravityOAuth('Choose a model'), false);
});
test('silence and negative status cannot count as successful authentication', () => {
  assert.equal(confirmedSession('codex', 'Not logged in'), false);
  assert.equal(confirmedSession('codex', 'Logged in using ChatGPT'), true);
  assert.equal(confirmedSession('antigravity', ''), false);
  assert.equal(confirmedSession('antigravity', 'You are currently not signed in'), false);
});
test('Quick Add recognizes OpenAI project keys and custom endpoints allow empty keys', () => {
  assert.equal(detectApiKeyProvider('sk-proj-' + 'x'.repeat(24)).service, 'openai');
  assert.equal(normalizeCustomApiProvider({ name: 'Local', baseUrl: 'http://localhost:8000/v1', key: '' }).key, '');
});

function authFixture(options = {}) {
  let read, exit, written = '', authenticated = false;
  const manager = new ProviderAuthManager({}, { spawn: () => ({ pid: 1, write: value => { written += value; }, kill: () => exit?.({ exitCode: 1 }), onData: callback => { read = callback; }, onExit: callback => { exit = callback; } }) }, { delay: 5, interval: 5, timeout: 80, ...options });
  manager.check = async () => ({ authenticated, context: { executable: 'agy', argsPrefix: [], cwd: '.', env: {} } });
  return { manager, read: value => read(value), written: () => written, authenticate: () => { authenticated = true; } };
}

test('Antigravity code submission survives repeated URLs and verifies the saved session', async t => {
  const f = authFixture(); t.after(() => f.manager.stopAll());
  await f.manager.start('antigravity', 7);
  f.read('https://accounts.google.com/auth?state=test\nEnter authorization code:');
  const sessionId = f.manager.snapshot('antigravity').sessionId;
  await assert.rejects(f.manager.submitAntigravityCode('test-code', sessionId, 8), /another CloudCode window/);
  await f.manager.submitAntigravityCode('test-code', sessionId, 7);
  f.read('https://accounts.google.com/auth?state=test\nEnter authorization code:');
  assert.equal(f.manager.snapshot('antigravity').status, 'verifying');
  await assert.rejects(f.manager.submitAntigravityCode('test-code', sessionId, 7), /waiting for a code/);
  f.authenticate(); await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.manager.snapshot('antigravity').status, 'success');
  assert.equal(f.written(), 'test-code\r');
  assert.equal(JSON.stringify(f.manager.snapshot('antigravity')).includes('test-code'), false);
});

test('Antigravity rejects old sessions, expired codes and bounded verification timeouts', async t => {
  const f = authFixture({ timeout: 20 }); t.after(() => f.manager.stopAll());
  await f.manager.start('antigravity', 7);
  f.read('https://accounts.google.com/auth?state=test\nPaste the code:');
  await assert.rejects(f.manager.submitAntigravityCode('test-code', 'old-session', 7), /expired/);
  await f.manager.submitAntigravityCode('test-code', f.manager.snapshot('antigravity').sessionId, 7);
  f.read('invalid_grant'); assert.equal(f.manager.snapshot('antigravity').status, 'error');
  f.manager.cancel('antigravity');
  await f.manager.start('antigravity', 7); f.read('https://accounts.google.com/auth?state=new\nPaste the code:');
  await f.manager.submitAntigravityCode('new-code', f.manager.snapshot('antigravity').sessionId, 7);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(f.manager.snapshot('antigravity').status, 'error');
  assert.match(f.manager.snapshot('antigravity').message, /fresh sign-in/);
});
