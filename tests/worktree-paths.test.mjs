import test from 'node:test';
import assert from 'node:assert/strict';
import { managedWorktreePaths } from '../desktop/worktree-paths.mjs';

test('SSH path operations use a fixed program and JSON data, preserving remote POSIX paths', async () => {
  const calls = [];
  const name = 'issue-12-1234abcd';
  const root = '/Users/test/repo with spaces';
  const result = await managedWorktreePaths({ kind: 'ssh', host: 'mini' }, root, '.git', name, true, async (executable, args, options) => {
    calls.push({ executable, args, options });
    return { code: 0, stdout: JSON.stringify({ root, common: root + '/.git', path: root + '/.cloudcode/worktrees/' + name, exists: false }), stderr: '' };
  });
  assert.equal(result.path, root + '/.cloudcode/worktrees/' + name);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.at(-1).includes(root));
  assert.deepEqual(JSON.parse(calls[0].options.input), { root, common: '.git', name, prepare: true });
  await assert.rejects(managedWorktreePaths({ kind: 'ssh', host: 'mini' }, root, '.git', '../escape', true, async () => assert.fail()), /Invalid managed/);
});

test('SSH path validation rejects failed and out-of-root responses', async () => {
  const workspace = { kind: 'ssh', host: 'mini' }, name = 'issue-1-1234abcd';
  await assert.rejects(managedWorktreePaths(workspace, '/repo', '.git', name, false, async () => ({ code: 1, stderr: 'unreachable' })), /validation failed/);
  await assert.rejects(managedWorktreePaths(workspace, '/repo', '.git', name, false, async () => ({ code: 0, stdout: JSON.stringify({ root: '/repo', common: '/repo/.git', path: '/outside' }) })), /Invalid remote/);
});
