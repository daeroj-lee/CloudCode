import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSshProfile, normalizeSshProfiles } from '../src/ssh-profile-settings.js';

const profile = {
  id: '12345678-abcd', name: 'Dev server', hostAlias: 'dev', hostname: 'dev.example.com', username: 'developer',
  authMethod: 'config', identityFile: '', portForwarding: [{ id: '87654321-abcd', remoteHost: '127.0.0.1', remotePort: 3000, localPort: 3000 }]
};

test('normalizes an SSH profile and its forwarding rules', () => {
  assert.deepEqual(normalizeSshProfile(profile), profile);
});

test('rejects invalid and duplicate forwarding ports', () => {
  assert.throws(() => normalizeSshProfile({ ...profile, portForwarding: [{ ...profile.portForwarding[0], localPort: 70000 }] }), /between 1 and 65535/);
  assert.throws(() => normalizeSshProfile({ ...profile, portForwarding: [profile.portForwarding[0], { ...profile.portForwarding[0], id: 'aaaaaaaa-bbbb', remotePort: 4000 }] }), /used more than once/);
});

test('requires a key path only for explicit key authentication', () => {
  assert.throws(() => normalizeSshProfile({ ...profile, authMethod: 'key' }), /identity file/);
  assert.equal(normalizeSshProfile({ ...profile, authMethod: 'password' }).authMethod, 'password');
});

test('drops malformed and duplicate saved profiles', () => {
  assert.equal(normalizeSshProfiles([profile, { ...profile, id: 'aaaaaaaa-bbbb' }, { broken: true }]).length, 1);
});
