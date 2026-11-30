import test from 'node:test';
import assert from 'node:assert/strict';
import { itemTransferArguments, prepareRemoteDestination, transferArguments } from '../desktop/workspace-transfer.mjs';

test('workspace transfer uses batch SCP, strict host checking, and no forwarded ports', () => {
  const args = transferArguments('mini', 'C:\\code\\app', '~/projects/app');
  assert.equal(args[0], '-r');
  assert.ok(args.includes('-B'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('ClearAllForwardings=yes'));
  assert.match(args.at(-1), /^mini:/);
});

test('workspace transfer rejects aliases and dangerous remote roots', () => {
  assert.throws(() => transferArguments('-oProxyCommand=bad', 'C:\\code', '~/app'), /Invalid SSH alias/);
  assert.throws(() => transferArguments('mini', 'C:\\code', '~'), /project folder/);
});

test('attachment transfer keeps local sources as separate noninteractive SCP arguments', () => {
  const sources = process.platform === 'win32' ? ['C:\\one file.txt', 'C:\\folder'] : ['/tmp/one file.txt', '/tmp/folder'];
  const args = itemTransferArguments('mini', sources, '/Users/example/project/.cloudcode/attachments/batch');
  assert.deepEqual(args.slice(-3, -1), sources);
  assert.equal(args.at(-1), 'mini:/Users/example/project/.cloudcode/attachments/batch/');
  assert.doesNotMatch(args.at(-1), /["']/);
  assert.ok(args.includes('-B'));
  assert.ok(args.includes('ClearAllForwardings=yes'));
});

test('remote destinations expand home on the SSH host before SCP starts', async () => {
  let observedCommand = '';
  const resolved = await prepareRemoteDestination('~/project/.cloudcode/attachments/batch', {
    async execute(_windowId, terminal, command, options) {
      observedCommand = command;
      assert.equal(terminal.cwd, '');
      assert.equal(options.timeoutMs, 120000);
      return { exitCode: 0, output: 'shell noise\n/Users/example/project/.cloudcode/attachments/batch\n' };
    }
  }, 7, { kind: 'ssh', host: 'mini', cwd: '~/project' });
  assert.equal(resolved, '/Users/example/project/.cloudcode/attachments/batch');
  const encoded = observedCommand.match(/b64decode\('([^']+)'\)/)?.[1];
  assert.ok(encoded);
  const script = Buffer.from(encoded, 'base64').toString('utf8');
  assert.match(script, /expanduser\(\)\.resolve\(\)/);
  assert.match(script, /mkdir\(parents=True,exist_ok=True\)/);
});

test('remote destination preparation rejects missing absolute output', async () => {
  await assert.rejects(() => prepareRemoteDestination('~/project', {
    async execute() { return { exitCode: 0, output: 'remote prompt only' }; }
  }, 7, { kind: 'ssh', host: 'mini' }), /valid absolute destination path/);
});
