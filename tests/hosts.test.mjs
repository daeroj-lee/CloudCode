import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { discoverHosts, tokens, validAlias } from '../server/hosts.mjs';
import { persistentSshArguments, sshArguments } from '../server/ssh.mjs';

test('discovery follows includes, avoids cycles, excludes patterns and never executes Match exec', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'config.d'));
  await writeFile(path.join(dir, 'config'), 'Host alpha beta *.corp !excluded\n IdentityFile secret-key\nInclude "config.d/*.conf"\nMatch exec "this-command-must-never-run"\nHost conditional\n');
  await writeFile(path.join(dir, 'config.d', 'one.conf'), 'Host "gamma" alpha\nInclude config\n');
  const result = await discoverHosts(path.join(dir, 'config'));
  assert.deepEqual(result.aliases, ['alpha', 'beta', 'conditional', 'gamma']);
  assert.equal(result.warnings.length, 2);
  assert.equal(JSON.stringify(result).includes('secret-key'), false);
});
test('persistent SSH keeps a strict tunnel-capable connection without a remote command', () => {
  const args = persistentSshArguments('dev-box');
  assert.equal(args.at(-1), 'dev-box');
  for (const option of ['-N', 'StrictHostKeyChecking=yes', 'BatchMode=yes', 'PermitLocalCommand=no', 'ForwardAgent=no', 'ClearAllForwardings=no']) assert.ok(args.includes(option));
  assert.equal(args.includes('echo CLOUDCODE_CONNECTED'), false);
});
test('missing config returns a helpful empty result', async () => {
  const result = await discoverHosts(path.join(os.tmpdir(), 'cloudcode-does-not-exist', 'config'));
  assert.deepEqual(result.aliases, []); assert.equal(result.warnings.length, 1);
});
test('quoted paths, comments and equals syntax', () => {
  assert.deepEqual(tokens('Include="C:\\Users\\Some User\\.ssh\\config" # comment'), ['Include', 'C:\\Users\\Some User\\.ssh\\config']);
  assert.deepEqual(tokens('Host alpha beta # comment'), ['Host', 'alpha', 'beta']);
  assert.throws(() => tokens('Host "unclosed'));
});
test('SSH uses the alias and fixed commands with strict host checking, never a local shell', () => {
  const args = sshArguments('dev-box', 'python');
  assert.deepEqual(args.slice(-2), ['dev-box', 'python3 -']);
  for (const option of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'PermitLocalCommand=no', 'ForwardAgent=no', 'ClearAllForwardings=yes']) assert.ok(args.includes(option));
  assert.ok(!args.includes('-F')); assert.ok(!args.includes('-i')); assert.ok(!args.includes('-J'));
  for (const alias of ['-oProxyCommand=bad', 'a;whoami', 'a b', '../key', 'x\nHost y', '']) {
    assert.equal(validAlias(alias), false); assert.throws(() => sshArguments(alias));
  }
  assert.throws(() => sshArguments('dev', 'shell'));
});
