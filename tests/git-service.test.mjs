import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitService, branchName, filePath, gitVersion, repositoryUrl, runProcess, truncatedWarning } from '../desktop/git-service.mjs';

async function git(cwd, args) {
  const result = await runProcess('git', args, { cwd });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}
const allowFileRunner = (executable, args, options) => {
  const safeArgs = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '-c' && args[index + 1] === 'protocol.file.allow=never') { index++; continue; }
    safeArgs.push(args[index]);
  }
  return runProcess(executable, safeArgs, { ...options, env: { ...(options?.env || {}), GIT_ALLOW_PROTOCOL: 'file' } });
};

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.name', 'CloudCode Test']);
  await git(root, ['config', 'user.email', 'cloudcode@example.invalid']);
  await writeFile(path.join(root, 'app.txt'), 'line 1\nline 2\nline 3\n');
  await git(root, ['add', '--', 'app.txt']);
  await git(root, ['commit', '-q', '-m', 'initial']);
  return root;
}

test('Git validators reject traversal, unsafe remotes, and malformed branches', () => {
  assert.equal(filePath('src/app.ts'), 'src/app.ts');
  assert.throws(() => filePath('../secret.txt'), /inside the repository/);
  assert.equal(branchName('feature/safe-name'), 'feature/safe-name');
  assert.throws(() => branchName('feature//bad'), /valid branch/);
  assert.deepEqual(repositoryUrl('https://github.com/acme/demo.git'), { url: 'https://github.com/acme/demo.git', hostname: 'github.com', repository: 'acme/demo' });
  assert.throws(() => repositoryUrl('https://token@github.com/acme/demo.git'), /without embedded credentials/);
  assert.deepEqual(gitVersion('git version 2.20.0.windows.1'), { version: '2.20.0', supported: true });
  assert.equal(gitVersion('git version 2.19.9').supported, false);
});

test('cloning carries the chosen profile through access validation, clone, and saved binding', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-profile-clone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commands = [], credentials = [], bindings = [];
  const service = new GitService({
    getWorkspace: () => ({ id: 'parent', kind: 'local', path: root, profile: 'Personal' }),
    approve: async () => true,
    credentialEnvironment: async (workspace, args) => { if (['ls-remote', 'clone'].includes(args[0])) credentials.push(workspace.profile); return {}; },
    runner: async (_exe, args) => { commands.push(args); return { code: 0, stdout: args.includes('--version') ? 'git version 2.45.0' : '', stderr: '' }; },
    onBinding: (id, binding) => bindings.push({ id, ...binding })
  });
  const cloned = await service.clone(1, 'parent', { url: 'https://github.com/Work/demo.git', branch: 'main', directory: 'demo', profile: 'Work' });
  assert.deepEqual(credentials, ['Work', 'Work']);
  assert.equal(bindings[0].id, cloned.id);
  assert.equal(bindings[0].profile, 'Work');
  assert.ok(commands.filter(args => args.includes('clone') || args.includes('ls-remote')).every(args => args.includes('credential.helper=') && args.includes('http.followRedirects=false')));
  await assert.rejects(service.clone(1, 'parent', { profile: '../Personal' }), /valid connection profile/);
});

test('Git service returns file-scoped bounded diff pages tied to a snapshot', async t => {
  const root = await repository(t), workspace = { id: 'local', kind: 'local', host: '', path: root };
  await writeFile(path.join(root, 'app.txt'), Array.from({ length: 60 }, (_, index) => `changed ${index + 1}`).join('\n'));
  const service = new GitService({ getWorkspace: () => workspace, approve: async () => true });
  const status = await service.execute(1, workspace.id, 'status');
  assert.equal(status.isRepository, true);
  assert.deepEqual(status.files.map(file => file.path), ['app.txt']);
  const first = await service.execute(1, workspace.id, 'diff', { file_path: 'app.txt', line_start: 1, line_end: 8 });
  assert.equal(first.line_start, 1);
  assert.equal(first.nextLine, 9);
  assert.equal(first.warning, truncatedWarning);
  const second = await service.execute(1, workspace.id, 'diff', { file_path: 'app.txt', line_start: 9, line_end: 16, snapshot: first.snapshot });
  assert.equal(second.snapshot, first.snapshot);
  await writeFile(path.join(root, 'app.txt'), 'different\n');
  await assert.rejects(service.execute(1, workspace.id, 'diff', { file_path: 'app.txt', line_start: 9, line_end: 16, snapshot: first.snapshot }), error => error.code === 'STALE_DIFF');
});

test('repository mutations require approval and reject changed state after approval', async t => {
  const root = await repository(t), workspace = { id: 'local', kind: 'local', host: '', path: root };
  await writeFile(path.join(root, 'new.txt'), 'new\n');
  let approvals = 0;
  const rejected = new GitService({ getWorkspace: () => workspace, approve: async () => { approvals++; return false; } });
  assert.equal((await rejected.execute(1, workspace.id, 'stage', { file_path: 'new.txt' })).status, 'rejected');
  assert.equal(approvals, 1);
  const changed = new GitService({ getWorkspace: () => workspace, approve: async () => { await writeFile(path.join(root, 'other.txt'), 'changed during approval\n'); return true; } });
  await assert.rejects(changed.execute(1, workspace.id, 'stage', { file_path: 'new.txt' }), error => error.code === 'STATE_CHANGED');
});

test('structured rebase previews only unpublished commits and cannot drop one', async t => {
  const root = await repository(t), remote = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-remote-'));
  t.after(() => rm(remote, { recursive: true, force: true }));
  await git(remote, ['init', '--bare', '-q']);
  await git(root, ['remote', 'add', 'origin', remote]);
  await git(root, ['push', '-q', '-u', 'origin', 'HEAD']);
  await writeFile(path.join(root, 'one.txt'), 'one\n'); await git(root, ['add', '--', 'one.txt']); await git(root, ['commit', '-q', '-m', 'one']);
  await writeFile(path.join(root, 'two.txt'), 'two\n'); await git(root, ['add', '--', 'two.txt']); await git(root, ['commit', '-q', '-m', 'two']);
  const workspace = { id: 'local', kind: 'local', host: '', path: root };
  const service = new GitService({ getWorkspace: () => workspace, approve: async () => true, runner: allowFileRunner });
  const preview = await service.execute(1, workspace.id, 'rebase-preview');
  assert.deepEqual(preview.commits.map(commit => commit.subject), ['one', 'two']);
  await assert.rejects(service.execute(1, workspace.id, 'rebase-apply', { previewId: preview.previewId, actions: [{ sha: preview.commits[0].sha, action: 'pick' }] }), error => error.code === 'INVALID_REBASE');
  const result = await service.execute(1, workspace.id, 'rebase-apply', { previewId: preview.previewId, actions: [
    { sha: preview.commits[1].sha, action: 'pick' }, { sha: preview.commits[0].sha, action: 'pick' }
  ] });
  assert.equal(result.status, 'completed');
  assert.match(result.recoveryRef, /^refs\/cloudcode\/recovery\//);
  assert.deepEqual((await git(root, ['log', '-2', '--format=%s'])).trim().split('\n'), ['one', 'two']);
});
