import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { validAlias } from '../server/hosts.mjs';
import { sshExecutable as systemSshExecutable } from '../server/ssh.mjs';

const port = value => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 0;
};

export function normalizeComfyTunnel(value) {
  if (!value || typeof value !== 'object') throw new Error('Remote ComfyUI tunnel settings are invalid.');
  const alias = typeof value.alias === 'string' ? value.alias.trim() : '';
  const localPort = port(value.localPort);
  const remotePort = port(value.remotePort);
  if (!validAlias(alias)) throw new Error('Choose a valid saved SSH profile for remote ComfyUI.');
  if (!localPort || !remotePort) throw new Error('ComfyUI tunnel ports must be between 1 and 65535.');
  return { alias, localPort, remotePort };
}

export function comfyTunnelArguments(value) {
  const tunnel = normalizeComfyTunnel(value);
  return ['-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ControlMaster=no',
    '-L', `127.0.0.1:${tunnel.localPort}:127.0.0.1:${tunnel.remotePort}`,
    tunnel.alias];
}

const sameTunnel = (left, right) => left?.alias === right?.alias && left?.localPort === right?.localPort && left?.remotePort === right?.remotePort;

export class ComfyTunnelService extends EventEmitter {
  #child = null;
  #desired = null;
  #state = 'stopped';
  #error = '';
  #retryTimer = null;
  #stopping = false;

  constructor({ spawnImpl = spawn, sshExecutable = systemSshExecutable, env = process.env, retryDelayMs = 5000, startupDelayMs = 500 } = {}) {
    super();
    if (typeof spawnImpl !== 'function' || typeof sshExecutable !== 'string' || !sshExecutable) throw new Error('ComfyUI tunnel requires OpenSSH.');
    this.spawnImpl = spawnImpl;
    this.sshExecutable = sshExecutable;
    this.env = env;
    this.retryDelayMs = retryDelayMs;
    this.startupDelayMs = startupDelayMs;
  }

  snapshot() {
    return { state: this.#state, error: this.#error, ...(this.#desired || {}) };
  }

  #publish() {
    const value = this.snapshot();
    this.emit('status', value);
    return value;
  }

  #scheduleRetry() {
    if (!this.#desired || this.#stopping || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void this.#start().catch(() => {});
    }, this.retryDelayMs);
    this.#retryTimer.unref?.();
  }

  async #start() {
    if (!this.#desired) return this.snapshot();
    if (this.#child && this.#state === 'ready') return this.snapshot();
    const desired = this.#desired;
    this.#state = 'starting';
    this.#error = '';
    this.#publish();
    const child = this.spawnImpl(this.sshExecutable, comfyTunnelArguments(desired), {
      windowsHide: true,
      shell: false,
      detached: false,
      env: { ...this.env },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    this.#child = child;
    child.stderr?.setEncoding?.('utf8');
    let diagnostic = '';
    child.stderr?.on?.('data', value => { diagnostic = (diagnostic + String(value || '')).slice(-2000); });

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        error ? reject(error) : resolve();
      };
      const timer = setTimeout(() => finish(), this.startupDelayMs);
      timer.unref?.();
      child.once('error', error => finish(new Error(`Could not start the ComfyUI SSH tunnel: ${error.message}`)));
      child.once('exit', code => finish(new Error(diagnostic.trim() || `ComfyUI SSH tunnel exited with code ${code ?? 'unknown'}.`)));
    }).catch(error => {
      if (this.#child === child) this.#child = null;
      this.#state = 'error';
      this.#error = error.message;
      this.#publish();
      this.#scheduleRetry();
      throw error;
    });

    if (this.#child !== child || !sameTunnel(this.#desired, desired)) throw new Error('ComfyUI SSH tunnel settings changed during startup.');
    this.#state = 'ready';
    this.#publish();
    child.once('exit', code => {
      if (this.#child !== child) return;
      this.#child = null;
      if (this.#stopping || !this.#desired) return;
      this.#state = 'error';
      this.#error = diagnostic.trim() || `ComfyUI SSH tunnel disconnected with code ${code ?? 'unknown'}.`;
      this.#publish();
      this.#scheduleRetry();
    });
    return this.snapshot();
  }

  async ensure(value) {
    const desired = normalizeComfyTunnel(value);
    if (this.#child && this.#state === 'ready' && sameTunnel(this.#desired, desired)) return this.snapshot();
    await this.stop(false);
    this.#desired = desired;
    return this.#start();
  }

  async stop(clearDesired = true) {
    if (clearDesired) this.#desired = null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    const child = this.#child;
    this.#child = null;
    if (!child) {
      this.#state = 'stopped';
      this.#error = '';
      return this.#publish();
    }
    this.#stopping = true;
    await new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 2000);
      timer.unref?.();
      child.once('exit', finish);
      try { child.kill(); } catch { finish(); }
    });
    this.#stopping = false;
    this.#state = 'stopped';
    this.#error = '';
    return this.#publish();
  }

  close() {
    return this.stop(true);
  }
}
