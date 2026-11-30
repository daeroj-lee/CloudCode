import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IssueTaskStore } from '../desktop/issue-task-store.mjs';
import { randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../desktop/atomic-json.mjs';

test('issue tasks retain executed test evidence and require explicit recovery after restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-task-test-'));
  try {
    const store = new IssueTaskStore(root);
    const task = store.create({ workspaceId: 'workspace', chatId: 'chat', issue: { number: 12, title: 'Fix parser' }, branch: 'issue/12', baseBranch: 'main', model: 'model', worktree: '/task' });
    store.transition(task.id, 'Working');
    store.recordTest(task.id, { command: 'npm test', exitCode: 1, output: 'parser failed' });
    const reopened = new IssueTaskStore(root);
    const restored = reopened.get(task.id);
    assert.equal(restored.state, 'Failed');
    assert.equal(restored.interrupted, true);
    assert.equal(restored.tests[0].exitCode, 1);
    assert.throws(() => reopened.recordTest(task.id, { command: 'npm test', output: 'passed' }), /exit code/);
    assert.throws(() => reopened.get('../outside'), /Invalid/);
    assert.equal(reopened.list('different').length, 0);
    const copy = reopened.get(task.id); copy.state = 'Published';
    assert.equal(reopened.get(task.id).state, 'Failed');
    reopened.transition(task.id, 'Cancelled');
    assert.throws(() => reopened.transition(task.id, 'Working'), /ended/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task IDs, transitions and persistence failure are validated without losing saved state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-task-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let fail = false;
  const store = new IssueTaskStore(root, { writer: (file, value) => { if (fail) throw new Error('disk unavailable'); writeJsonAtomic(file, value); } });
  const input = { id: randomUUID(), workspaceId: 'workspace', chatId: 'chat', issue: { number: 1, title: 'Test' }, branch: 'task', baseBranch: 'main', model: 'model', worktree: '/task' };
  const task = store.create(input);
  assert.equal(task.id, input.id);
  assert.throws(() => store.create(input), /duplicate/);
  assert.throws(() => store.create({ ...input, id: '-'.repeat(36) }), /Invalid/);
  assert.throws(() => store.transition(task.id, 'Published'), /Invalid task transition/);
  store.transition(task.id, 'Awaiting approval');
  fail = true;
  assert.throws(() => store.transition(task.id, 'Provisioning'), /disk unavailable/);
  assert.equal(store.get(task.id).state, 'Awaiting approval');
  fail = false;
  store.transition(task.id, 'Provisioning');
  const restored = new IssueTaskStore(root).get(task.id);
  assert.equal(restored.interrupted, true);
  assert.equal(restored.state, 'Failed');
  assert.equal(restored.worktree, '/task');
});
