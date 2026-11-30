import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderManagedSshConfig, saveManagedSshConfig } from '../desktop/managed-ssh-config.mjs';

const profile = { id: '12345678-abcd', name: 'Mini', hostAlias: '', hostname: '10.0.0.8', username: 'dev', authMethod: 'key', identityFile: 'C:\\Users\\dev\\.ssh\\id_ed25519', portForwarding: [{ id: '87654321-abcd', remoteHost: '127.0.0.1', remotePort: 3000, localPort: 3001 }] };

test('custom SSH profiles produce a stable alias, identity, and local forwarding rule', () => {
  const result = renderManagedSshConfig([profile]);
  assert.equal(result.profiles[0].hostAlias, 'cloudcode-12345678abcd');
  assert.match(result.content, /Host cloudcode-12345678abcd/);
  assert.match(result.content, /LocalForward 127\.0\.0\.1:3001 127\.0\.0\.1:3000/);
  assert.match(result.content, /IdentityFile "C:\\\\Users/);
});

test('saving profiles creates one managed include without replacing existing SSH config', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-ssh-'));
  const first = await saveManagedSshConfig([profile], home);
  await saveManagedSshConfig([profile], home);
  assert.equal((await readFile(first.configFile, 'utf8')).match(/Include config\.d\/\*\.conf/g)?.length, 1);
  assert.match(await readFile(first.managedFile, 'utf8'), /Host cloudcode-12345678abcd/);
});

test('forwarding an existing alias does not replace its original HostName', () => {
  const result = renderManagedSshConfig([{ ...profile, hostAlias: 'mini', hostname: 'mini', authMethod: 'config', identityFile: '' }]);
  assert.match(result.content, /Host mini/);
  assert.doesNotMatch(result.content, /HostName/);
  assert.match(result.content, /LocalForward/);
});
