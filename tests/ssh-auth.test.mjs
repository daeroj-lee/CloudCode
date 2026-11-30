import test from 'node:test';
import assert from 'node:assert/strict';
import { needsInteractiveSshAuthentication } from '../src/ssh-auth.js';

test('SSH authentication failures request an interactive terminal fallback', () => {
  assert.equal(needsInteractiveSshAuthentication('Permission denied (publickey,password,keyboard-interactive).'), true);
  assert.equal(needsInteractiveSshAuthentication('Load key: incorrect passphrase supplied to decrypt private key'), true);
});

test('network and host verification failures do not request password fallback', () => {
  assert.equal(needsInteractiveSshAuthentication('Connection refused'), false);
  assert.equal(needsInteractiveSshAuthentication('Host key verification failed.'), false);
  assert.equal(needsInteractiveSshAuthentication('Operation timed out'), false);
});
