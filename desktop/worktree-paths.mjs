import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { sshArguments, sshExecutable } from '../server/ssh.mjs';

const program = `import json,sys,pathlib,os
p=json.load(sys.stdin)
root=pathlib.Path(p['root']).resolve(strict=True)
common=pathlib.Path(p['common'])
if not common.is_absolute(): common=root/common
common=common.resolve(strict=True)
current=root
for segment in ['.cloudcode','worktrees']:
 current=current/segment
 if current.is_symlink(): raise Exception('Managed worktree parent is a symlink')
 if p['prepare']: current.mkdir(exist_ok=True)
 if current.exists() and not current.is_dir(): raise Exception('Managed worktree parent is not a directory')
target=current/p['name']
if target.is_symlink(): raise Exception('Worktree path is a symlink')
print(json.dumps({'root':str(root),'common':str(common),'path':str(target),'exists':os.path.lexists(target)}))
`;
export async function managedWorktreePaths(workspace, root, common, name, prepare, runner, signal) {
  if (!/^issue-[1-9][0-9]*-[a-f0-9]{8}$/.test(name)) throw new Error('Invalid managed worktree name.');
  if (workspace.kind === 'ssh') {
    const args = sshArguments(workspace.host);
    args[args.length - 1] = `python3 -c "import base64;exec(base64.b64decode('${Buffer.from(program).toString('base64')}'))"`;
    const result = await runner(sshExecutable, args, { input: JSON.stringify({ root, common, name, prepare }), signal });
    if (result.code) throw new Error('Remote worktree path validation failed: ' + result.stderr.slice(-1000));
    const value = JSON.parse(result.stdout);
    if (!value.path?.startsWith(value.root + '/.cloudcode/worktrees/') || !path.posix.isAbsolute(value.common)) throw new Error('Invalid remote worktree path response.');
    return value;
  }
  root = await realpath(root);
  common = await realpath(path.resolve(root, common));
  let current = root;
  for (const segment of ['.cloudcode', 'worktrees']) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error('Managed worktree parent must be a real directory.');
    if (prepare && !info) await mkdir(current);
    if (info || prepare) { if (await realpath(current) !== current) throw new Error('Managed worktree parent resolves outside its expected path.'); }
  }
  const target = path.join(current, name);
  const info = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (info?.isSymbolicLink()) throw new Error('Worktree path is a symlink.');
  signal?.throwIfAborted();
  return { root, common, path: target, exists: Boolean(info) };
}
