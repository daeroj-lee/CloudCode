import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { validAlias } from '../server/hosts.mjs';
import { sshExecutable as systemSshExecutable } from '../server/ssh.mjs';
import { CappedCommandOutput } from './output-limits.mjs';


function remoteWorkingDirectory(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /[\r\n]/.test(value) || Buffer.byteLength(value, 'utf8') > 1024) return '';
  const directory = value.trim();
  if (directory === '~') return 'cd -- "$HOME"';
  if (directory.startsWith('~/')) return `cd -- "$HOME"/${singleQuote(directory.slice(2))}`;
  return `cd -- ${singleQuote(directory)}`;
}

function singleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function agentSshArguments(alias, command) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  return ['-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    alias,
    command];
}

function terminateProcess(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); }
  catch { try { child.kill('SIGTERM'); } catch { /* The command already exited. */ } }
}

export class CommandExecutionService {
  #spawn;
  #localExecutable;
  #sshExecutable;
  #cwd;
  #env;
  #emitData;
  #running = new Map();

  constructor({ spawnImpl = spawn, localExecutable, sshExecutable = systemSshExecutable, cwd, env = process.env, emitData = () => {} } = {}) {
    if (typeof spawnImpl !== 'function' || !localExecutable || !cwd) throw new Error('Command execution requires a process spawner, local shell, and working directory.');
    this.#spawn = spawnImpl;
    this.#localExecutable = localExecutable;
    this.#sshExecutable = sshExecutable;
    this.#cwd = cwd;
    this.#env = env;
    this.#emitData = emitData;
  }

  execute(windowId, target, command, { timeoutMs = 120000, input = '', silent = false } = {}) {
    if (!Number.isInteger(windowId) || windowId <= 0) throw new Error('Invalid CloudCode window identifier.');
    if (!target || !['local', 'ssh'].includes(target.backend)) throw new Error('Start the integrated terminal before running an agent command.');
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command, 'utf8') > 8192) throw new Error('Invalid agent command.');
    if (typeof input !== 'string' || input.includes('\0') || Buffer.byteLength(input, 'utf8') > 1024 * 1024) throw new Error('Invalid agent command input.');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 600000) throw new Error('Invalid agent command timeout.');
    if (this.#running.has(windowId)) throw new Error('Another agent command is already running in this window.');

    const remote = target.backend === 'ssh';
    const executable = remote ? this.#sshExecutable : this.#localExecutable;
    const remoteDirectory = remoteWorkingDirectory(target.cwd);
    const effectiveCommand = remoteDirectory ? `${remoteDirectory} && ${command.trim()}` : command.trim();
    const localCwd = !remote && typeof target.cwd === 'string' && path.isAbsolute(target.cwd) ? target.cwd : this.#cwd;
    const args = remote ? agentSshArguments(target.alias, effectiveCommand)
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command.trim()];
    const child = this.#spawn(executable, args, {
      shell: false,
      windowsHide: true,
      cwd: localCwd,
      detached: process.platform !== 'win32',
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...this.#env, TERM: 'xterm-256color', HOMEBREW_NO_INTERACTIVE: '1', DEBIAN_FRONTEND: 'noninteractive', CI: '1', SSH_ASKPASS_REQUIRE: 'never' }
    });

    if (!silent) this.#emitData(windowId, `\r\n[AGENT] ${command.trim()}\r\n`, target.terminalId || '');
    return new Promise((resolve, reject) => {
      const captured = new CappedCommandOutput();
      let settled = false, terminationError;
      const finish = (error, exitCode = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.#running.get(windowId)?.child === child) this.#running.delete(windowId);
        if (error) reject(error);
        else {
          if (!silent) this.#emitData(windowId, `\r\n[AGENT] Command exited with code ${exitCode}.\r\n`, target.terminalId || '');
          resolve({ backend: target.backend, alias: target.alias || '', exitCode: Number.isInteger(exitCode) ? exitCode : -1,
            output: captured.value(), outputTruncated: captured.truncated, totalOutputChars: captured.totalChars });
        }
      };
      const append = value => {
        const text = String(value);
        captured.append(text);
        if (!silent) this.#emitData(windowId, text, target.terminalId || '');
      };
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on?.('data', append);
      child.stderr?.on?.('data', append);
      if (input) {
        child.stdin?.on?.('error', error => finish(new Error(`Cannot send agent tool input: ${error.message}`)));
        child.stdin?.end?.(input);
      }
      child.once('error', error => finish(new Error(`Cannot start the ${remote ? 'SSH' : 'local'} command process: ${error.message}`)));
      child.once('close', code => finish(terminationError, code));
      const timer = setTimeout(() => {
        terminationError = new Error(`Agent command timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
        terminateProcess(child);
        if (!target.task) finish(terminationError);
      }, timeoutMs);
      this.#running.set(windowId, { child, cancel: () => {
        terminationError = new Error('Agent command interrupted by the user.');
        terminateProcess(child);
        if (!target.task) finish(terminationError);
      } });
    });
  }

  cancel(windowId) {
    const running = this.#running.get(windowId);
    if (!running) return false;
    running.cancel();
    return true;
  }

  closeAll() {
    for (const windowId of [...this.#running.keys()]) this.cancel(windowId);
  }
}
