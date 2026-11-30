import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { providerRuntimePath } from '../server/runtime-paths.mjs';
import { resolveCli } from '../server/cli-resolver.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export class AntigravityService extends EventEmitter {
  #child = null;
  #activeCommand = null;
  #state = 'stopped';
  #logs = [];
  #env;

  constructor(env = process.env) {
    super();
    this.#env = env;
  }

  snapshot() { return { state: this.#state, logs: [...this.#logs] }; }

  #log(level, text) {
    const entry = { level, text: String(text).trim().slice(0, 2000), at: Date.now() };
    if (!entry.text) return;
    this.#logs = [...this.#logs, entry].slice(-200);
    this.emit('log', entry);
  }

  async #run(args, timeout = 30000) {
    const { executable, argsPrefix } = await resolveCli('antigravity', this.#env);
    if (this.#child) throw new Error('An Antigravity service command is already running.');
    const root = providerRuntimePath('antigravity');
    const cwd = path.join(root, 'workspace');
    await mkdir(cwd, { recursive: true });
    const env = { ...this.#env, USERPROFILE: path.join(root, 'profile') };
    const command = new Promise((resolve, reject) => {
      const child = spawn(executable, [...argsPrefix, ...args], { windowsHide: true, shell: false, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.#child = child;
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill(), timeout);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', value => { stdout += value; this.#log('info', value); });
      child.stderr.on('data', value => { stderr += value; this.#log('error', value); });
      child.once('error', error => { clearTimeout(timer); this.#child = null; reject(error); });
      child.once('close', code => {
        clearTimeout(timer);
        this.#child = null;
        if (code === 0) resolve({ stdout, stderr });
        else reject(new Error((stderr || stdout || `Antigravity exited with code ${code}.`).trim().slice(-1000)));
      });
    });
    this.#activeCommand = command;
    try { return await command; }
    finally { if (this.#activeCommand === command) this.#activeCommand = null; }
  }

  async start() {
    if (this.#state === 'running' || this.#state === 'starting') return this.snapshot();
    this.#state = 'starting';
    this.#log('info', 'Starting Antigravity background service.');
    try {
      await this.#run(['remote-control', 'start']);
      this.#state = 'running';
      this.#log('info', 'Antigravity background service is running.');
    } catch (error) {
      this.#state = 'error';
      this.#log('error', error.message);
    }
    return this.snapshot();
  }

  async status() {
    try {
      await this.#run(['remote-control', 'status'], 15000);
      this.#state = 'running';
    } catch (error) {
      this.#state = 'error';
      this.#log('error', error.message);
    }
    return this.snapshot();
  }

  async stop() {
    if (this.#child) {
      const activeCommand = this.#activeCommand;
      this.#child.kill();
      await activeCommand?.catch(() => {});
    }
    if (this.#state === 'stopped') return this.snapshot();
    this.#state = 'stopping';
    try {
      await this.#run(['remote-control', 'stop'], 15000);
      this.#state = 'stopped';
      this.#log('info', 'Antigravity background service stopped.');
    } catch (error) {
      this.#state = 'error';
      this.#log('error', `Could not stop Antigravity background service: ${error.message}`);
    }
    return this.snapshot();
  }
}
