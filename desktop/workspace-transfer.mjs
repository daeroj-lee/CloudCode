import { execFile, spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { validAlias } from '../server/hosts.mjs';
import { CappedCommandOutput } from './output-limits.mjs';

const scpExecutable = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'scp.exe') : '/usr/bin/scp';

function remotePath(value) {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > 1024 || result.includes('\0') || /[\r\n]/.test(result)) throw new Error('The remote workspace path is invalid.');
  if (['/', '~', '.', '..'].includes(result)) throw new Error('Choose a project folder rather than the remote home or filesystem root.');
  return result;
}

function terminate(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); } }
}

function run(executable, args, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } });
    const output = new CappedCommandOutput();
    child.stdout?.setEncoding?.('utf8'); child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', value => output.append(value)); child.stderr?.on?.('data', value => output.append(value));
    let settled = false;
    const finish = (error, code = -1) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve({ code, output: output.value(), outputTruncated: output.truncated }); };
    child.once('error', error => finish(new Error(`Cannot start workspace transfer: ${error.message}`)));
    child.once('close', code => finish(null, Number.isInteger(code) ? code : -1));
    const timer = setTimeout(() => { terminate(child); finish(new Error('Workspace transfer timed out after 10 minutes.')); }, timeoutMs);
  });
}

export function transferArguments(alias, source, destination) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  return ['-r', '-p', '-B', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ClearAllForwardings=yes', '--', path.join(source, '.'), `${alias}:${remotePath(destination).replace(/\/$/, '')}/`];
}

export function itemTransferArguments(alias, sources, destination) {
  if (!validAlias(alias) || !Array.isArray(sources) || !sources.length || sources.some(source => typeof source !== 'string' || !path.isAbsolute(source))) {
    throw new Error('Invalid SSH attachment transfer.');
  }
  return ['-r', '-p', '-B', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ClearAllForwardings=yes', '--', ...sources, `${alias}:${remotePath(destination).replace(/\/$/, '')}/`];
}

export async function prepareRemoteDestination(destination, commandExecution, windowId, terminal) {
  const target = remotePath(destination);
  const script = `import pathlib\np=pathlib.Path(${JSON.stringify(target)}).expanduser().resolve()\np.mkdir(parents=True,exist_ok=True)\nprint(p.as_posix())`;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const prepared = await commandExecution.execute(windowId, { ...terminal, cwd: '' }, `python3 -c "import base64;exec(base64.b64decode('${encoded}'))"`, { timeoutMs: 120000 });
  if (prepared.exitCode !== 0) throw new Error(prepared.output.trim() || 'Could not create the remote destination folder.');
  const resolved = prepared.output.trim().split(/\r?\n/).findLast(line => /^\/[\S ]+$/.test(line.trim()))?.trim();
  if (!resolved || resolved.includes('\0') || /[\r\n]/.test(resolved)) throw new Error('The SSH host did not return a valid absolute destination path.');
  return resolved;
}

export async function copyLocalItems({ sources, names, alias, destination, commandExecution, windowId, terminal }) {
  if (!Array.isArray(names) || names.length !== sources.length) throw new Error('Attachment transfer metadata is invalid.');
  const target = await prepareRemoteDestination(destination, commandExecution, windowId, terminal);
  const result = await run(scpExecutable, itemTransferArguments(alias, sources, target));
  if (result.code !== 0) throw new Error(result.output.trim() || `Attachment transfer failed with exit code ${result.code}.`);
  return { copied: true, alias, destination: target, names, output: result.output, outputTruncated: result.outputTruncated };
}

export async function copyLocalWorkspace({ source, alias, destination, commandExecution, windowId, terminal }) {
  const root = await realpath(source);
  if (!(await stat(root)).isDirectory()) throw new Error('The local workspace source is not a folder.');
  const target = await prepareRemoteDestination(destination, commandExecution, windowId, terminal);
  const result = await run(scpExecutable, transferArguments(alias, root, target));
  if (result.code !== 0) throw new Error(result.output.trim() || `Workspace copy failed with exit code ${result.code}.`);
  return { copied: true, source: root, alias, destination: target, output: result.output, outputTruncated: result.outputTruncated };
}

export async function deleteRemoteWorkspace({ alias, destination, commandExecution, windowId, terminal }) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  const target = remotePath(destination);
  const script = `import pathlib,shutil\np=pathlib.Path(${JSON.stringify(target)}).expanduser().resolve()\nh=pathlib.Path.home().resolve()\nassert p not in (pathlib.Path('/'),h), 'Refusing to delete a root folder.'\nassert h in p.parents, 'Remote workspace must be below the remote home folder.'\nshutil.rmtree(p)`;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const result = await commandExecution.execute(windowId, { ...terminal, cwd: '' }, `python3 -c "import base64;exec(base64.b64decode('${encoded}'))"`, { timeoutMs: 120000 });
  if (result.exitCode !== 0) throw new Error(result.output.trim() || 'The remote workspace folder could not be deleted.');
  return { deleted: true, alias, destination: target };
}
