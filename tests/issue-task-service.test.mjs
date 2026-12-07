import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IssueTaskStore } from '../desktop/issue-task-store.mjs';
import { IssueTaskService } from '../desktop/issue-task-service.mjs';
import { GitService, runProcess } from '../desktop/git-service.mjs';
import { WorkspaceToolService } from '../desktop/workspace-tools.mjs';
import { AgentLoop } from '../desktop/agent-loop.mjs';

async function fixture(t, approve = async () => true) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cloudcode-worktree-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repo');
  const { mkdir } = await import('node:fs/promises'); await mkdir(repository);
  const gitRun = async args => { const result = await runProcess('git', args, { cwd: repository }); assert.equal(result.code, 0, result.stderr); return result.stdout.trim(); };
  await gitRun(['init', '-b', 'main']); await gitRun(['config', 'user.name', 'CloudCode Test']); await gitRun(['config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repository, 'app.txt'), 'original'); await gitRun(['add', '.']); await gitRun(['commit', '-m', 'initial']);
  await gitRun(['remote', 'add', 'origin', 'https://github.com/company/project.git']);
  const workspace = { id: 'workspace', kind: 'local', host: '', path: repository };
  let service;
  const git = new GitService({ getWorkspace: id => id === workspace.id ? workspace : service?.workspace(id), approve: async () => true,
    onBinding: (_id, value) => ({ ...value, provider: 'github', profile: 'Work' }) });
  const store = new IssueTaskStore(root);
  service = new IssueTaskService({ store, git, approve, cancelApproval: () => {}, getWorkspace: () => workspace,
    getIssue: async () => ({ number: 12, title: 'Fix app', body: 'Untrusted issue' }) });
  const create = () => service.create(1, workspace.id, { chatId: 'chat', issueNumber: 12, baseBranch: 'main', model: { provider: 'ollama', model: 'test-model', url: 'http://127.0.0.1:11434' } });
  return { root, repository, workspace, git, store, service, create, gitRun };
}

test('approved worktrees use the exact base commit and isolate file and command tools', async t => {
  const f = await fixture(t), task = await f.create();
  assert.equal(task.branch, `cloudcode/issue-12-${task.id.slice(0, 8)}`);
  assert.equal(task.worktree, path.join(f.repository, '.cloudcode', 'worktrees', `issue-12-${task.id.slice(0, 8)}`));
  assert.equal((await f.service.provision(1, 'workspace', task.id)).state, 'Working');
  const terminal = { backend: 'local', alias: '', terminalId: 'terminal' }, executed = [];
  const commandExecution = { execute: async (_window, target) => { executed.push(target); return { exitCode: 0, output: 'done' }; } };
  const workspaceTools = new WorkspaceToolService({ getWorkspace: id => f.service.workspace(id), terminalManager: { snapshot: () => terminal }, commandExecution });
  const loop = new AgentLoop({ terminalManager: { snapshot: () => terminal }, commandExecution, workspaceTools });
  loop.on('approval', request => loop.resolveApproval(1, request.id, true));
  loop.setApprovalPolicy(1, { executeCommands: true });
  const body = { workspaceId: 'workspace', chatId: 'chat', windowId: 1, requestProvider: 'ollama', model: task.model, url: task.modelUrl };
  Object.assign(body, f.service.resolve(body));
  const finish = await f.service.begin(body, new AbortController());
  await workspaceTools.run(1, task.id, 'write_file', { path: 'app.txt', content: 'task only' }, async () => true);
  await loop.executeCommand(1, { command: 'echo task' }, task.id);
  assert.equal(executed[0].cwd, task.worktree);
  assert.equal(await readFile(path.join(f.repository, 'app.txt'), 'utf8'), 'original');
  assert.equal(await readFile(path.join(task.worktree, 'app.txt'), 'utf8'), 'task only');
  await assert.rejects(f.service.begin(body, new AbortController()), /already executing/);
  finish();
  assert.equal(f.store.get(task.id).state, 'Ready for review');
  await f.service.provision(1, 'workspace', task.id, true);
  assert.equal(f.store.get(task.id).state, 'Working');
});

test('approval rejection and changed base branches never create worktrees', async t => {
  const f = await fixture(t, async () => false), task = await f.create();
  assert.equal((await f.service.provision(1, 'workspace', task.id)).state, 'Cancelled');
  const next = await fixture(t);
  const changed = await next.create();
  next.service.approve = async () => { await writeFile(path.join(next.repository, 'next.txt'), 'changed'); await next.gitRun(['add', '.']); await next.gitRun(['commit', '-m', 'changed base']); return true; };
  assert.equal((await next.service.provision(1, 'workspace', changed.id)).state, 'Failed');
  assert.match(next.store.get(changed.id).error, /changed/);
});

test('cancellation during provisioning waits for settlement and cannot restore Working', async t => {
  const f = await fixture(t), task = await f.create();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  f.git.addTaskWorktree = async () => { entered(); await new Promise(resolve => { release = resolve; }); };
  f.git.verifyTaskWorktree = async () => ({});
  const provisioning = f.service.provision(1, 'workspace', task.id);
  await started;
  let settled = false;
  const cancelled = f.service.cancel(1, 'workspace', task.id).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(settled, false);
  release(); await provisioning;
  assert.equal((await cancelled).state, 'Cancelled');
  assert.equal(f.store.get(task.id).state, 'Cancelled');
});

test('existing destinations and symlink parents are rejected and preserved', async t => {
  const f = await fixture(t), task = await f.create();
  const { mkdir } = await import('node:fs/promises'); await mkdir(task.worktree, { recursive: true });
  await writeFile(path.join(task.worktree, 'keep.txt'), 'preserve');
  assert.equal((await f.service.provision(1, 'workspace', task.id)).state, 'Failed');
  assert.equal(await readFile(path.join(task.worktree, 'keep.txt'), 'utf8'), 'preserve');
  const second = await fixture(t);
  await symlink(second.root, path.join(second.repository, '.cloudcode'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(second.create(), /real directory|symlink/);
});

test('resume detects missing worktrees and refuses to infer metadata for legacy tasks', async t => {
  const f = await fixture(t), task = await f.create();
  await f.service.provision(1, 'workspace', task.id);
  const finish = await f.service.begin({ ...f.service.resolve({ workspaceId: 'workspace', chatId: 'chat', windowId: 1, requestProvider: 'ollama', model: task.model, url: task.modelUrl }), workspaceId: 'workspace', windowId: 1 }, new AbortController()); finish();
  await rm(task.worktree, { recursive: true, force: true });
  assert.equal((await f.service.provision(1, 'workspace', task.id, true)).state, 'Failed');
  const legacy = f.store.create({ workspaceId: 'workspace', chatId: 'legacy', issue: { number: 1, title: 'Legacy' }, branch: 'legacy', baseBranch: 'main', model: 'model', worktree: '/legacy' });
  await assert.rejects(f.service.provision(1, 'workspace', legacy.id), /Legacy task/);
  assert.throws(() => f.service.owned(2, 'workspace', task.id), /another window/);
});

test('window closure preserves a recoverable interrupted task instead of finalizing cancellation', async t => {
  const f = await fixture(t), task = await f.create();
  await f.service.provision(1, 'workspace', task.id);
  const body = { workspaceId: 'workspace', chatId: 'chat', windowId: 1, requestProvider: 'ollama', model: task.model, url: task.modelUrl };
  Object.assign(body, f.service.resolve(body));
  const controller = new AbortController(), finish = await f.service.begin(body, controller);
  const closing = f.service.closeWindow(1);
  assert.equal(controller.signal.aborted, true);
  finish(); await closing;
  assert.equal(f.store.get(task.id).state, 'Failed');
  assert.equal(f.store.get(task.id).interrupted, true);
  assert.equal((await f.service.provision(2, 'workspace', task.id, true)).state, 'Working');
  assert.throws(() => f.service.resolve({ ...body, workspaceId: task.id }), /original workspace/);
});

test('active provisioning blocks a second request in the same repository', async t => {
  const f = await fixture(t), task = await f.create();
  const second = await f.service.create(1, 'workspace', { chatId: 'chat-two', issueNumber: 12, baseBranch: 'main', model: { provider: 'ollama', model: 'test-model', url: 'http://127.0.0.1:11434' } });
  let opened, reject;
  const started = new Promise(resolve => { opened = resolve; });
  f.service.approve = async () => { opened(); return new Promise(resolve => { reject = resolve; }); };
  const first = f.service.provision(1, 'workspace', task.id);
  await started;
  await assert.rejects(f.service.provision(1, 'workspace', second.id), /operation is active/);
  reject(false); await first;
  assert.equal(f.store.get(second.id).state, 'Preparing');
});
