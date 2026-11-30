import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ForgeRuntimeManager } from '../desktop/forge-service.mjs';
import { GitBrowserAuth } from '../desktop/git-browser-auth.mjs';

const connection = profile => ({ provider: 'github', host: 'github.com', profile });
const result = (stdout = '', code = 0) => ({ stdout, stderr: '', code });

test('browser sign-ins isolate CLI configurations and save credentials only through main-process callback', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configurations = [], saved = [], progress = [];
  const manager = new ForgeRuntimeManager(root, { runner: async (_exe, args, options) => {
    if (args[0] === '--version') return result('gh test');
    assert.equal(options.env.GH_TOKEN, '');
    assert.equal(options.env.GITHUB_ENTERPRISE_TOKEN, '');
    if (args[1] === 'login') {
      configurations.push(options.env.GH_CONFIG_DIR);
      options.onOutput('First copy your one-time code: ABCD-');
      options.onOutput('1234\nhttps://github.com/login/device\n');
      return result();
    }
    if (args[1] === 'status') return result('Logged in to github.com account alice (keyring)');
    return result(`secret-${configurations.length}`);
  } });
  const service = new GitBrowserAuth({ runtime: manager, saveToken: async (value, token) => saved.push([value.profile, token]), openExternal: async () => {} });
  for (const profile of ['Personal', 'Work']) await service.start(1, connection(profile), value => progress.push(value));
  assert.notEqual(configurations[0], configurations[1]);
  assert.deepEqual(saved, [['Personal', 'secret-1'], ['Work', 'secret-2']]);
  assert.equal(progress.at(-1).code, 'ABCD-1234');
  assert.ok(!JSON.stringify(progress).includes('secret-'));
  assert.deepEqual(await readdir(path.join(root, 'git-auth')), []);
});

test('plaintext fallback and failed login remove temporary configuration and never save a profile', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const failure of ['plaintext', 'login']) {
    let saved = false;
    const manager = new ForgeRuntimeManager(root, { runner: async (_exe, args, options) => {
      if (args[0] === '--version') return result();
      if (args[1] === 'login') {
        await writeFile(path.join(options.env.GH_CONFIG_DIR, 'hosts.yml'), 'oauth_token: DO-NOT-LEAK');
        return result('DO-NOT-LEAK', failure === 'login' ? 1 : 0);
      }
      return result('Logged in (configuration file)');
    } });
    await assert.rejects(manager.auth('github', 'github.com', { saveToken: async () => { saved = true; } }), error => !error.message.includes('DO-NOT-LEAK'));
    assert.equal(saved, false);
    assert.deepEqual(await readdir(path.join(root, 'git-auth')), []);
  }
});

test('sign-in ownership binds browser links, prevents duplicates, and cancellation preserves other sessions', async () => {
  const pending = new Map(), updates = [], opened = [], saved = [];
  const runtime = { auth: async (_provider, _host, options) => {
    options.onProgress({ code: 'ABCD-1234', url: 'https://github.com/login/device' });
    await new Promise((resolve, reject) => {
      pending.set(options.signal, { resolve, options });
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
    await options.saveToken('private');
  } };
  const service = new GitBrowserAuth({ runtime, saveToken: async value => saved.push(value.profile), openExternal: async url => opened.push(url) });
  const personal = service.start(1, connection('Personal'), value => updates.push(value));
  const company = service.start(2, connection('Work'), value => updates.push(value));
  await assert.rejects(service.start(1, connection('Work'), () => {}), /cancel/);
  const session = updates.find(value => value.profile === 'Personal' && value.url);
  await assert.rejects(service.open(2, session.sessionId), /expired/);
  await service.open(1, session.sessionId);
  assert.deepEqual(opened, ['https://github.com/login/device']);
  const cancelled = assert.rejects(personal, /cancelled/);
  service.cancel(1); await cancelled;
  const active = [...pending.entries()].find(([signal]) => !signal.aborted)[1];
  active.resolve(); await company;
  assert.deepEqual(saved, ['Work']);
  await assert.rejects(service.open(1, session.sessionId), /expired/);
  assert.equal(service.sessions.size, 0);
});

test('expired sign-ins abort and release ownership without saving credentials', async () => {
  const service = new GitBrowserAuth({ timeoutMs: 10, runtime: { auth: async (_provider, _host, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }, saveToken: async () => assert.fail('must not save'), openExternal: async () => {} });
  await assert.rejects(service.start(1, connection('Personal'), () => {}), /expired/);
  assert.equal(service.sessions.size, 0);
});
