import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sshExecutable, sshArguments } from '../server/ssh.mjs';
import { connectionFromBinding } from '../server/forge-connection.mjs';
import { managedWorktreePaths } from './worktree-paths.mjs';

export const truncatedWarning = '[OUTPUT TRUNCATED: DO NOT ASSUME MISSING CODE WAS DELETED. USE PAGINATION TO VIEW REST.]';
export class RepositoryError extends Error {
  constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}
export function text(value, label, limit = 1024) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value) || Buffer.byteLength(value) > limit) throw new RepositoryError('INVALID_INPUT', `Invalid ${label}.`);
  return value;
}
export function filePath(value) {
  const result = text(value, 'file path').replaceAll('\\', '/');
  if (result.startsWith('/') || /^[a-z]:/i.test(result) || result.split('/').some(p => p === '..' || p.toLowerCase() === '.git')) throw new RepositoryError('INVALID_PATH', 'Choose a file inside the repository.');
  return result;
}
export function branchName(value) {
  text(value, 'branch', 200);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) || /\.\.|\/\/|\.$|\/$|\.lock(?:\/|$)/.test(value)) throw new RepositoryError('INVALID_BRANCH', 'Use a valid branch name.');
  return value;
}
export function repositoryUrl(value) {
  text(value, 'repository URL');
  const ssh = /^git@([a-zA-Z0-9.-]+):([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+)$/.exec(value);
  const url = ssh ? new URL(`https://${ssh[1]}/${ssh[2]}`) : new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname) throw new RepositoryError('INVALID_REMOTE', 'Use an HTTPS or git@host repository URL without embedded credentials.');
  const repository = url.pathname.replace(/^\//, '').replace(/\.git$/, '');
  if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(repository) || repository.split('/').includes('..')) throw new RepositoryError('INVALID_REMOTE', 'Invalid repository path.');
  return { url: value, hostname: url.host, repository };
}
export function gitVersion(output) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  return { version: match ? match.slice(1).filter(Boolean).join('.') : '', supported: Boolean(match && (+match[1] > 2 || (+match[1] === 2 && +match[2] >= 20))) };
}
export function parseStatus(output) {
  const records = output.split('\0');
  const files = [];
  let branch = '', head = '', ahead = 0, behind = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith('# branch.head ')) branch = record.slice(14);
    else if (record.startsWith('# branch.oid ')) head = record.slice(13);
    else if (record.startsWith('# branch.ab ')) {
      const match = /\+(\d+) -(\d+)/.exec(record); if (match) { ahead = +match[1]; behind = +match[2]; }
    } else if (/^[12u] /.test(record)) {
      const fields = record.split(' '), count = record[0] === '1' ? 8 : record[0] === '2' ? 9 : 10;
      const xy = fields[1], name = fields.slice(count).join(' ');
      files.push({ path: name, index: xy[0], worktree: xy[1], conflict: record[0] === 'u', ...(record[0] === '2' ? { originalPath: records[++i] } : {}) });
    } else if (record.startsWith('? ')) files.push({ path: record.slice(2), index: '?', worktree: '?', conflict: false });
  }
  return { branch, head, ahead, behind, files, dirty: files.length > 0, conflicts: files.filter(f => f.conflict).map(f => f.path) };
}

export function runProcess(executable, args, { cwd, input = '', env = {}, timeoutMs = 120000, signal, onOutput, waitForExit = false, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, signal });
    let stdout = '', stderr = '', bytes = 0, failure;
    const timer = setTimeout(() => { failure = new RepositoryError('TIMEOUT', 'Repository operation timed out.'); child.kill(); }, timeoutMs);
    const append = (value, error) => {
      bytes += value.length;
      if (bytes > maxBytes) { failure = new RepositoryError('OUTPUT_LIMIT', `Output exceeds the operation limit. Narrow your request. ${truncatedWarning}`); child.kill(); return; }
      if (error) stderr += value.toString('utf8'); else stdout += value.toString('utf8');
      onOutput?.(value.toString('utf8'));
    };
    child.stdout.on('data', value => append(value, false));
    child.stderr.on('data', value => append(value, true));
    child.stdin.on('error', () => {});
    child.once('error', error => { if (waitForExit && child.pid && error.name === 'AbortError') { failure = error; return; } clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); if (failure) reject(failure); else resolve({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

// Only this fixed program runs in the SSH shell; all paths and Git arguments arrive as JSON data.
const remoteRunner = `import sys,json,subprocess,pathlib,os
p=json.load(sys.stdin)
root=pathlib.Path(p["cwd"]).expanduser().resolve()
env=dict(os.environ,GIT_TERMINAL_PROMPT="0",GCM_INTERACTIVE="never")
temporary=None
try:
 credential=p.get("credential")
 if credential:
  import tempfile,shutil
  temporary=tempfile.mkdtemp(prefix="cloudcode-git-")
  helper=pathlib.Path(temporary)/"askpass.py"
  helper.write_text("import os,sys\\np=sys.argv[1] if len(sys.argv)>1 else ''\\nprint(os.environ.get('CLOUDCODE_GIT_USERNAME','oauth2') if 'username' in p.lower() else os.environ['CLOUDCODE_GIT_TOKEN'])\\n",encoding="utf-8")
  helper.chmod(0o700)
  env.update(GIT_ASKPASS=str(helper),CLOUDCODE_GIT_USERNAME=credential["username"],CLOUDCODE_GIT_TOKEN=credential["token"])
 r=subprocess.run(["git"]+p["args"],cwd=str(root),env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120)
 if len(r.stdout)+len(r.stderr)>8388608: raise Exception("Git output exceeds 8 MiB; narrow the request.")
 print(json.dumps({"code":r.returncode,"stdout":r.stdout.decode("utf-8","replace"),"stderr":r.stderr.decode("utf-8","replace")}))
except Exception as e: print(json.dumps({"code":1,"stdout":"","stderr":str(e)}))
finally:
 if temporary:
  shutil.rmtree(temporary,ignore_errors=True)
`;
const remoteCommand = `python3 -c "import base64;exec(base64.b64decode('${Buffer.from(remoteRunner).toString('base64')}'))"`;
const baseArgs = ['--no-pager', '-c', 'color.ui=false', '-c', 'core.quotePath=false', '-c', 'diff.external=', '-c', 'protocol.file.allow=never'];
const readActions = new Set(['status', 'diff', 'log', 'branches', 'stash-list', 'version']);
export class GitService {
  constructor({ getWorkspace, approve, runner = runProcess, credentialEnvironment = async () => ({}), remoteCredential = async () => null, onBinding = () => {} }) {
    this.getWorkspace = getWorkspace; this.approve = approve; this.runner = runner; this.credentialEnvironment = credentialEnvironment; this.remoteCredential = remoteCredential; this.onBinding = onBinding; this.locks = new Set(); this.controllers = new Map(); this.rebasePreviews = new Map(); this.activeRebases = new Map();
  }
  async run(workspace, args, options = {}) {
    if (!workspace?.path) throw new RepositoryError('NO_WORKSPACE', 'Choose a folder-backed workspace.');
    let result;
    if (workspace.kind === 'ssh') {
      const sshArgs = sshArguments(workspace.host);
      sshArgs[sshArgs.length - 1] = remoteCommand;
      const credential = await this.remoteCredential(workspace, args);
      const remote = await this.runner(sshExecutable, sshArgs, { ...options, input: JSON.stringify({ cwd: workspace.path, args: [...baseArgs, ...(workspace.profile && workspace.profile !== 'Default' ? ['-c', 'credential.helper=', '-c', 'http.followRedirects=false'] : []), ...args], ...(credential ? { credential } : {}) }) });
      if (remote.code) throw new RepositoryError('SSH_FAILED', remote.stderr.slice(0, 2000) || 'SSH failed.');
      try { result = JSON.parse(remote.stdout); } catch { throw new RepositoryError('SSH_PROTOCOL', 'Remote Git returned an invalid response. Python 3 is required.'); }
    } else {
      const cwd = await realpath(workspace.path);
      if (!(await stat(cwd)).isDirectory()) throw new RepositoryError('NO_WORKSPACE', 'Workspace folder is unavailable.');
      const { cleanup, ...environment } = await this.credentialEnvironment(workspace, args);
      try { result = await this.runner('git', [...baseArgs, ...(workspace.profile && workspace.profile !== 'Default' ? ['-c', 'credential.helper=', '-c', 'http.followRedirects=false'] : []), ...args], { ...options, cwd, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(options.env || {}), ...environment } }); }
      finally { await cleanup?.(); }
    }
    if (result.code !== 0 && !options.allowFailure) throw new RepositoryError(/auth|credential|permission denied/i.test(result.stderr) ? 'AUTH_FAILED' : 'GIT_FAILED', result.stderr.trim().slice(0, 3000) || 'Git operation failed.');
    return result;
  }
  async version(workspace) {
    try { return gitVersion((workspace ? await this.run(workspace, ['--version']) : await this.runner('git', ['--version'])).stdout); }
    catch { return { version: '', supported: false }; }
  }
  async taskPreview(workspaceId, baseBranch, name, signal) {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) throw new Error('Choose an available repository workspace.');
    if (!(await this.version(workspace)).supported) throw new Error('Git 2.20 or later is required on the workspace host.');
    branchName(baseBranch);
    const root = (await this.run(workspace, ['rev-parse', '--show-toplevel'], { signal })).stdout.trim();
    const rooted = { ...workspace, path: root };
    const common = (await this.run(rooted, ['rev-parse', '--git-common-dir'], { signal })).stdout.trim();
    const commit = (await this.run(rooted, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`], { signal })).stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('Base branch returned an invalid commit.');
    const paths = await managedWorktreePaths(workspace, root, common, name, false, this.runner, signal);
    const repository = await this.inspect(rooted);
    return { workspace: rooted, binding: repository.binding, baseCommit: commit, ...paths };
  }
  async addTaskWorktree(preview, branch, name, signal) {
    branchName(branch);
    const paths = await managedWorktreePaths(preview.workspace, preview.root, preview.common, name, true, this.runner, signal);
    if (paths.exists || paths.path !== preview.path) throw new Error('Worktree destination already exists or changed. Nothing was overwritten.');
    const branchExists = await this.run(preview.workspace, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true, signal });
    if (branchExists.code === 0) throw new Error('Task branch already exists. Nothing was overwritten.');
    if (branchExists.code !== 1) throw new Error('Could not check the task branch.');
    signal?.throwIfAborted();
    await this.run(preview.workspace, ['worktree', 'add', '-b', branch, paths.path, preview.baseCommit], { signal, waitForExit: true });
  }
  async verifyTaskWorktree(task, signal) {
    const name = `issue-${task.issue.number}-${task.id.slice(0, 8)}`;
    const preview = await this.taskPreview(task.workspaceId, task.baseBranch, name, signal);
    if (!preview.exists || preview.path !== task.worktree || preview.common !== task.commonDirectory || preview.root !== task.repositoryRoot) throw new Error('Task worktree is missing or belongs to a different repository.');
    const entries = (await this.run(preview.workspace, ['worktree', 'list', '--porcelain', '-z'], { signal })).stdout;
    const registered = entries.split('\0\0').some(record => record.split('\0').includes(`worktree ${task.worktree.replaceAll('\\', '/')}`) && record.split('\0').includes(`branch refs/heads/${task.branch}`));
    if (!registered) throw new Error('The expected branch and worktree are not registered together.');
    const child = { ...preview.workspace, id: task.id, path: task.worktree };
    const childCommon = (await this.run(child, ['rev-parse', '--git-common-dir'], { signal })).stdout.trim();
    const paths = await managedWorktreePaths(child, task.worktree, childCommon, name, false, this.runner, signal);
    if (paths.common !== task.commonDirectory || (await this.run(child, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal })).stdout.trim() !== task.branch) throw new Error('Task worktree branch or repository identity changed.');
    return preview;
  }
  async inspect(workspace) {
    const probe = await this.run(workspace, ['rev-parse', '--show-toplevel'], { allowFailure: true });
    if (probe.code) return { isRepository: false, files: [] };
    const state = parseStatus((await this.run(workspace, ['status', '--porcelain=v2', '--branch', '-z'])).stdout);
    const remote = (await this.run(workspace, ['remote', 'get-url', 'origin'], { allowFailure: true })).stdout.trim();
    let parsed = null; try { parsed = repositoryUrl(remote); } catch { /* Local repositories need not have a forge remote. */ }
    const binding = { workspaceId: workspace.id, root: probe.stdout.trim(), remote: parsed ? remote : '', branch: state.branch, ...parsed };
    const savedBinding = this.onBinding(workspace.id, binding) || binding;
    return { isRepository: true, ...state, binding: savedBinding };
  }
  async fingerprint(workspace) {
    const status = await this.run(workspace, ['status', '--porcelain=v2', '--branch', '-z']);
    const diff = await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'], { allowFailure: true });
    const remote = await this.run(workspace, ['remote', 'get-url', 'origin'], { allowFailure: true });
    return createHash('sha256').update(status.stdout).update(diff.stdout).update(remote.stdout).digest('hex');
  }
  async execute(windowId, workspaceId, action, args = {}) {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) throw new RepositoryError('NO_WORKSPACE', 'Workspace no longer exists.');
    const key = `${workspace.kind}:${workspace.host || ''}:${workspace.path}`;
    const common = await this.run(workspace, ['rev-parse', '--git-common-dir'], { allowFailure: true });
    const commonPath = common.code ? '' : (workspace.kind === 'ssh' ? (await managedWorktreePaths(workspace, workspace.path, common.stdout.trim(), 'issue-1-00000000', false, this.runner)).common : await realpath(path.resolve(workspace.path, common.stdout.trim())));
    const commonKey = `task:${workspace.host || ''}:${commonPath}`;
    if (this.locks.has(commonKey)) throw new RepositoryError('BUSY', 'Task provisioning is updating this repository. Retry after it finishes.');
    if (this.locks.has(key)) throw new RepositoryError('BUSY', 'Another repository operation is in progress.');
    this.locks.add(key); this.locks.add(commonKey);
    try {
      if (!(await this.version(workspace)).supported) throw new RepositoryError('GIT_REQUIRED', 'Install Git 2.20 or later on this workspace host.');
      if (action === 'version') return this.version(workspace);
      const before = await this.inspect(workspace);
      if (!before.isRepository) throw new RepositoryError('NOT_REPOSITORY', 'This workspace is not a Git repository.');
      if (action === 'status') return before;
      if (!readActions.has(action)) {
        const fingerprint = await this.fingerprint(workspace);
        const usesRemoteCredential = workspace.kind === 'ssh' && ['fetch', 'pull', 'push'].includes(action);
        const approved = await this.approve(windowId, { action: 'repository_mutation', summary: `${action} in ${workspace.path}\n${JSON.stringify(args)}${usesRemoteCredential ? '\nThe trusted SSH host can access the selected account credential only while this operation runs.' : ''}`, backend: workspace.kind, alias: workspace.host });
        if (!approved) return { status: 'rejected', message: 'User rejected the repository operation.' };
        if (fingerprint !== await this.fingerprint(workspace)) throw new RepositoryError('STATE_CHANGED', 'Repository changed during approval. Refresh and request approval again.');
      }
      const git = async argv => (await this.run(workspace, argv)).stdout;
      if (action === 'diff') {
        const target = filePath(args.file_path);
        const patch = await git(['diff', '--no-ext-diff', '--no-textconv', ...(args.staged ? ['--cached'] : []), '--', target]);
        const snapshot = createHash('sha256').update(patch).digest('hex');
        if (args.snapshot && args.snapshot !== snapshot) throw new RepositoryError('STALE_DIFF', 'The diff changed. Reload the first page.');
        const lines = patch.split('\n'), start = args.line_start ?? 1, end = args.line_end ?? start + 199;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start >= 500) throw new RepositoryError('INVALID_PAGE', 'Request between 1 and 500 patch lines.');
        const more = end < lines.length;
        return { file_path: target, snapshot, line_start: start, line_end: Math.min(end, lines.length), totalLines: lines.length, nextLine: more ? end + 1 : null, binary: /^Binary files /m.test(patch), content: lines.slice(start - 1, end).join('\n'), ...(more || start > 1 ? { warning: truncatedWarning } : {}) };
      }
      if (action === 'log') return { content: await git(['log', '-30', '--format=%h %s', '--']) };
      if (action === 'branches') return { branches: (await git(['branch', '--format=%(refname:short)'])).trim().split('\n') };
      if (action === 'stash-list') return { content: await git(['stash', 'list', '--format=%gd %s']) };
      if (action === 'rebase-preview') {
        if (workspace.kind !== 'local') throw new RepositoryError('UNSUPPORTED_OPERATION', 'Structured rebase is currently limited to local repositories. SSH repositories can still fetch, pull, and push safely.');
        if (before.dirty) throw new RepositoryError('DIRTY_WORKTREE', 'Commit or stash changes before preparing a rebase.', { files: before.files.map(file => file.path) });
        await git(['fetch', '--prune', 'origin']);
        const upstreamResult = await this.run(workspace, ['rev-parse', '--verify', '@{upstream}'], { allowFailure: true });
        if (upstreamResult.code) throw new RepositoryError('NO_UPSTREAM', 'Set an upstream branch before preparing a rebase.');
        const upstream = upstreamResult.stdout.trim();
        const rows = (await git(['log', '--reverse', '--format=%H%x09%s', `${upstream}..HEAD`])).trim().split('\n').filter(Boolean);
        const commits = rows.map(row => { const separator = row.indexOf('\t'); return { sha: row.slice(0, separator), subject: row.slice(separator + 1) }; });
        if (!commits.length) throw new RepositoryError('NO_COMMITS', 'There are no unpublished local commits to rebase.');
        for (const commit of commits) {
          const branches = await git(['branch', '-r', '--contains', commit.sha, '--format=%(refname:short)']);
          const tags = await git(['tag', '--contains', commit.sha]);
          if (branches.trim() || tags.trim()) throw new RepositoryError('PUBLISHED_HISTORY', 'Rebase is blocked because at least one affected commit is reachable from a known remote branch or tag.', { commit: commit.sha, branches: branches.trim().split('\n').filter(Boolean), tags: tags.trim().split('\n').filter(Boolean) });
        }
        const previewId = randomUUID(), fingerprint = await this.fingerprint(workspace);
        this.rebasePreviews.set(previewId, { key, fingerprint, upstream, commits, createdAt: Date.now() });
        return { previewId, upstream, commits, allowedActions: ['pick', 'reword', 'squash', 'fixup'], expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() };
      }
      if (action === 'rebase-apply') {
        if (workspace.kind !== 'local') throw new RepositoryError('UNSUPPORTED_OPERATION', 'Structured rebase is currently limited to local repositories.');
        const preview = this.rebasePreviews.get(args.previewId);
        if (!preview || preview.key !== key || Date.now() - preview.createdAt > 10 * 60 * 1000) throw new RepositoryError('STALE_REBASE', 'The rebase preview expired. Refresh it and request approval again.');
        if (preview.fingerprint !== await this.fingerprint(workspace)) throw new RepositoryError('STATE_CHANGED', 'Repository changed after the rebase preview. Refresh and review a new plan.');
        if (!Array.isArray(args.actions) || args.actions.length !== preview.commits.length) throw new RepositoryError('INVALID_REBASE', 'The plan must include every previewed commit exactly once. Commit dropping is not allowed.');
        const expected = new Map(preview.commits.map(commit => [commit.sha, commit]));
        const seen = new Set(), actions = args.actions.map((item, index) => {
          const commit = expected.get(item?.sha), operation = item?.action;
          if (!commit || seen.has(item.sha) || !['pick', 'reword', 'squash', 'fixup'].includes(operation)) throw new RepositoryError('INVALID_REBASE', 'Use each previewed commit once with pick, reword, squash, or fixup.');
          if (index === 0 && ['squash', 'fixup'].includes(operation)) throw new RepositoryError('INVALID_REBASE', 'The first commit cannot be squashed or fixed up.');
          if (operation === 'reword') text(item.message, 'reworded commit message', 4000);
          seen.add(item.sha); return { ...commit, action: operation, ...(operation === 'reword' ? { message: item.message.trim() } : {}) };
        });
        if (seen.size !== expected.size) throw new RepositoryError('INVALID_REBASE', 'The plan cannot omit commits.');
        const temporary = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-rebase-'));
        const planPath = path.join(temporary, 'plan.json'), sequencePath = path.join(temporary, 'sequence.cjs'), editorPath = path.join(temporary, 'editor.cjs');
        const recoveryRef = `refs/cloudcode/recovery/${new Date().toISOString().replace(/[:.]/g, '-')}-${before.head.slice(0, 10)}`;
        await writeFile(planPath, JSON.stringify(actions), { mode: 0o600 });
        await writeFile(sequencePath, `const fs=require('node:fs');const plan=JSON.parse(fs.readFileSync(process.env.CLOUDCODE_REBASE_PLAN,'utf8'));fs.writeFileSync(process.argv[2],plan.map(x=>x.action+' '+x.sha+' '+x.subject).join('\\n')+'\\n');\n`, { mode: 0o700 });
        await writeFile(editorPath, `const fs=require('node:fs');const plan=JSON.parse(fs.readFileSync(process.env.CLOUDCODE_REBASE_PLAN,'utf8'));const file=process.argv[2],current=fs.readFileSync(file,'utf8'),first=current.split(/\\r?\\n/).find(x=>x&&!x.startsWith('#'));const item=plan.find(x=>x.action==='reword'&&x.subject===first);if(item)fs.writeFileSync(file,item.message+'\\n');\n`, { mode: 0o700 });
        await git(['update-ref', recoveryRef, before.head]);
        const executable = process.execPath.replaceAll('"', '');
        const env = { ELECTRON_RUN_AS_NODE: '1', CLOUDCODE_REBASE_PLAN: planPath, GIT_SEQUENCE_EDITOR: `"${executable}" "${sequencePath}"`, GIT_EDITOR: `"${executable}" "${editorPath}"` };
        const result = await this.run(workspace, ['rebase', '-i', '--rebase-merges=no-rebase-cousins', preview.upstream], { allowFailure: true, env });
        const state = await this.inspect(workspace);
        this.rebasePreviews.delete(args.previewId);
        if (result.code && state.conflicts.length) {
          this.activeRebases.set(key, { temporary, env, recoveryRef });
          throw new RepositoryError('CONFLICT', 'Rebase paused with confirmed conflicts. Resolve the listed files, then request continue or abort.', { conflicts: state.conflicts, recoveryRef });
        }
        await rm(temporary, { recursive: true, force: true });
        if (result.code) throw new RepositoryError('REBASE_FAILED', result.stderr.trim().slice(0, 2000) || 'Rebase failed.', { recoveryRef });
        return { status: 'completed', recoveryRef, output: result.stdout };
      }
      if (action === 'rebase-continue') {
        if (workspace.kind !== 'local') throw new RepositoryError('UNSUPPORTED_OPERATION', 'Structured rebase continuation is currently limited to local repositories.');
        const active = this.activeRebases.get(key);
        if (!active) throw new RepositoryError('NO_OPERATION', 'No CloudCode structured rebase is waiting to continue.');
        const result = await this.run(workspace, ['rebase', '--continue'], { allowFailure: true, env: active.env });
        const state = await this.inspect(workspace);
        if (result.code && state.conflicts.length) throw new RepositoryError('CONFLICT', 'Rebase still has confirmed conflicts. Resolve the listed files, then request continue or abort.', { conflicts: state.conflicts, recoveryRef: active.recoveryRef });
        if (result.code) throw new RepositoryError('REBASE_FAILED', result.stderr.trim().slice(0, 2000) || 'Rebase continuation failed.', { recoveryRef: active.recoveryRef });
        await rm(active.temporary, { recursive: true, force: true }); this.activeRebases.delete(key);
        return { status: 'completed', recoveryRef: active.recoveryRef, output: result.stdout };
      }
      if (['checkout', 'pull', 'rebase'].includes(action) && before.dirty) throw new RepositoryError('DIRTY_WORKTREE', 'Save changes in an approved commit or stash before continuing.', { files: before.files.map(f => f.path), conflicts: before.conflicts });
      if (action === 'stage') return { output: await git(['add', '--', filePath(args.file_path)]) };
      if (action === 'unstage') return { output: await git(['reset', 'HEAD', '--', filePath(args.file_path)]) };
      if (action === 'create-branch') return { output: await git(['checkout', '-b', branchName(args.branch)]) };
      if (action === 'checkout') return { output: await git(['checkout', branchName(args.branch), '--']) };
      if (action === 'commit') {
        for (const field of ['user.name', 'user.email']) {
          const identity = await this.run(workspace, ['config', '--get', field], { allowFailure: true });
          if (!identity.stdout.trim()) throw new RepositoryError('IDENTITY_REQUIRED', `Configure ${field} for this repository before committing.`);
        }
        return { output: await git(['commit', '-m', text(args.message, 'commit message', 4000)]) };
      }
      if (action === 'fetch') return { output: await git(['fetch', 'origin']) };
      if (action === 'pull') {
        await git(['fetch', 'origin']);
        const state = await this.inspect(workspace);
        if (state.ahead && state.behind) throw new RepositoryError('DIVERGED', 'Branches diverged. Review commits and propose a recovery branch or approved rebase.', { ahead: state.ahead, behind: state.behind, conflicts: state.conflicts });
        return { output: await git(['pull', '--ff-only', 'origin', branchName(before.branch)]) };
      }
      if (action === 'push') return { output: await git(['push', '--set-upstream', 'origin', branchName(before.branch)]) };
      if (action === 'stash-save') return { output: await git(['stash', 'push', '-u', '-m', `CloudCode ${new Date().toISOString()}`]) };
      if (action === 'stash-apply') {
        if (!/^stash@\{\d{1,5}\}$/.test(args.stash || '')) throw new RepositoryError('INVALID_STASH', 'Select a stash from the list.');
        return { output: await git(['stash', 'apply', args.stash]) };
      }
      if (action === 'abort') {
        for (const [marker, command] of [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge']]) {
          const check = await this.run(workspace, ['rev-parse', '--git-path', marker]);
          if (workspace.kind === 'local' && await stat(path.resolve(workspace.path, check.stdout.trim())).catch(() => null)) {
            const output = await git([command, '--abort']), active = this.activeRebases.get(key);
            if (active) { await rm(active.temporary, { recursive: true, force: true }); this.activeRebases.delete(key); }
            return { output, recoveryRef: active?.recoveryRef || '' };
          }
        }
        throw new RepositoryError('NO_OPERATION', 'No supported local merge or rebase operation is active.');
      }
      throw new RepositoryError('UNSUPPORTED_OPERATION', 'This repository operation is not supported.');
    } finally { this.locks.delete(key); this.locks.delete(commonKey); }
  }
  async clone(windowId, workspaceId, { url, branch, directory, profile = 'Default', provider }) {
    if (typeof profile !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(profile)) throw new RepositoryError('INVALID_PROFILE', 'Choose a valid connection profile.');
    const original = this.getWorkspace(workspaceId);
    const parsed = repositoryUrl(url);
    const connection = connectionFromBinding({ ...parsed, profile, provider });
    if (!connection && profile !== 'Default') throw new RepositoryError('INVALID_PROVIDER', 'Choose GitHub or GitLab for this connection profile.');
    const workspace = original ? { ...original, profile, provider: connection?.provider } : null;
    if (!workspace) throw new RepositoryError('NO_WORKSPACE', 'Choose a destination workspace.');
    if (!(await this.version(workspace)).supported) throw new RepositoryError('GIT_REQUIRED', 'Install Git 2.20 or later on this workspace host.');
    repositoryUrl(url); branchName(branch);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(directory || '')) throw new RepositoryError('INVALID_PATH', 'Use a simple new folder name.');
    if (!await this.approve(windowId, { action: 'repository_mutation', summary: `Clone ${url} branch ${branch} into ${workspace.path}/${directory}` })) return { status: 'rejected' };
    await this.run(workspace, ['ls-remote', '--exit-code', url, `refs/heads/${branch}`]);
    await this.run(workspace, ['clone', '--branch', branch, '--', url, directory]);
    const cloned = { status: 'completed', id: randomUUID(), name: directory, kind: workspace.kind, host: workspace.host || '', path: workspace.kind === 'ssh' ? `${workspace.path.replace(/\/$/, '')}/${directory}` : path.join(workspace.path, directory) };
    this.onBinding(cloned.id, { workspaceId: cloned.id, remote: url, branch, profile, ...(connection ? { provider: connection.provider } : {}), ...parsed });
    return cloned;
  }
  async close() {
    const directories = [...this.activeRebases.values()].map(value => value.temporary);
    this.activeRebases.clear(); this.rebasePreviews.clear();
    await Promise.allSettled(directories.map(directory => rm(directory, { recursive: true, force: true })));
  }
}
