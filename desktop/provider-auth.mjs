import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { providerRuntimePath } from '../server/runtime-paths.mjs';
import { resolveCli } from '../server/cli-resolver.mjs';

const execFileAsync = promisify(execFile);
const providers = new Set(['codex', 'antigravity']);
export function validAuthUrl(provider, value) {
  try {
    const url = new URL(value);
    const keys = [...url.searchParams.keys()];
    return providers.has(provider) && keys.length === new Set(keys).size && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (provider === 'codex' ? url.hostname === 'auth.openai.com' : url.hostname === 'accounts.google.com');
  } catch { return false; }
}
export function confirmedSession(provider, output) {
  if (/not (?:logged|signed) in|sign[ -]?in required|log[ -]?in required|authenticate/i.test(output)) return false;
  return provider === 'codex' ? /logged in/i.test(output) : /^gemini-[a-z0-9.-]+(?:\s|$)/m.test(output);
}


function cleanOutput(value) {
  return String(value || '').replace(/\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-_][0-?]*[ -/]*[@-~])/g, '').replace(/\r/g, '');
}

function authUrls(value) {
  const raw = String(value || '');
  const linked = [...raw.matchAll(/\x1B\]8;[^;\x07\x1B]*;(https:\/\/[^\x07\x1B]+)(?:\x07|\x1B\\)/gi)].map(match => match[1]);
  const visible = [...cleanOutput(raw).matchAll(/https:\/\/[^\s<>"']+/gi)].map(match => match[0].replace(/[),.;]+$/, ''));
  return [...linked, ...visible];
}

export function parseCodexDeviceAuth(value) {
  const text = cleanOutput(value);
  const url = authUrls(value).find(item => validAuthUrl('codex', item)) || '';
  const code = text.match(/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){1,3}\b/i)?.[0]?.toUpperCase() || '';
  return { url, code };
}

export function parseAntigravityAuth(value) {
  const text = cleanOutput(value);
  const url = authUrls(value).find(item => validAuthUrl('antigravity', item)) || '';
  const needsCode = /authorization code|enter (?:the )?code|paste (?:the )?code/i.test(text) || Boolean(url);
  return { url, needsCode };
}

export function shouldSelectAntigravityOAuth(value) {
  const text = cleanOutput(value);
  return /Select login method:/i.test(text) && />\s*1\.\s*Google OAuth/i.test(text);
}

function stopProcess(child, env) {
  if (!child) return;
  if (!child.treeKill || !child.pid) { child.kill(); return; }
  const taskkill = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
}

function launchAuthProcess(provider, context, args, terminalApi) {
  const commandArgs = [...context.argsPrefix, ...args];
  if (provider === 'antigravity') {
    if (!terminalApi?.spawn) throw new Error('Secure Antigravity sign-in requires the CloudCode desktop terminal service.');
    const terminal = terminalApi.spawn(context.executable, commandArgs, {
      name: 'xterm-256color', cols: 120, rows: 40, cwd: context.cwd,
      env: { ...context.env, TERM: 'xterm-256color' }
    });
    return {
      pid: terminal.pid,
      treeKill: false,
      write: value => terminal.write(value),
      kill: () => terminal.kill(),
      onData: callback => terminal.onData(callback),
      onError: () => {},
      onExit: callback => terminal.onExit(({ exitCode }) => callback(exitCode))
    };
  }
  const child = spawn(context.executable, commandArgs, {
    cwd: context.cwd, env: context.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin.on('error', () => {});
  return {
    pid: child.pid,
    treeKill: true,
    write: value => child.stdin.write(value),
    kill: () => child.kill(),
    onData: callback => {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', callback);
      child.stderr.on('data', callback);
    },
    onError: callback => child.once('error', callback),
    onExit: callback => child.once('close', callback)
  };
}

export class ProviderAuthManager extends EventEmitter {
  #children = new Map();
  #states = new Map();
  #verificationTimers = new Map();
  #verificationDeadlines = new Map();
  #owners = new Map();
  #verificationOptions;
  #env;
  #terminalApi;

  constructor(env = process.env, terminalApi = null, verificationOptions = {}) {
    super();
    this.#env = env;
    this.#terminalApi = terminalApi;
    this.#verificationOptions = { timeout: 60000, delay: 1500, interval: 2000, ...verificationOptions };
  }

  snapshot(provider) {
    return this.#states.get(provider) || { provider, status: 'idle', url: '', code: '', needsCode: false, message: '' };
  }

  #publish(provider, patch) {
    const state = { ...this.snapshot(provider), ...patch, provider };
    this.#states.set(provider, state);
    this.emit('state', state);
    return state;
  }

  async #context(provider) {
    if (provider === 'codex') {
      const workspace = path.join(providerRuntimePath('codex'), 'workspace');
      await mkdir(workspace, { recursive: true });
      return { ...await resolveCli('codex', this.#env), cwd: workspace, env: { ...this.#env } };
    }
    const root = providerRuntimePath('antigravity');
    const profile = path.join(root, 'profile');
    const workspace = path.join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    return {
      ...await resolveCli('antigravity', this.#env), cwd: workspace,
      env: { ...this.#env, USERPROFILE: profile, SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22', SSH_CLIENT: '127.0.0.1 50000 22' }
    };
  }

  async check(provider) {
    if (!providers.has(provider)) throw new Error('Unsupported authentication provider.');
    const context = await this.#context(provider);
    try {
      const args = provider === 'codex' ? ['login', 'status'] : ['models'];
      const { stdout, stderr } = await execFileAsync(context.executable, [...context.argsPrefix, ...args], { cwd: context.cwd, env: context.env, windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024 });
      const output = cleanOutput(stdout + '\n' + stderr);
      const authenticated = confirmedSession(provider, output);
      return { authenticated, output: output.slice(-2000), context };
    } catch (error) {
      if (['ENOENT', 'EACCES', 'EINVAL'].includes(error.code)) throw new Error(`Unable to launch ${provider === 'codex' ? 'Codex' : 'Google Antigravity'} CLI: ${error.message}`);
      const output = cleanOutput((error.stdout || '') + '\n' + (error.stderr || ''));
      return { authenticated: false, output: output.slice(-2000), context };
    }
  }

  assertOwner(provider, owner = 0) {
    if (this.#owners.has(provider) && this.#owners.get(provider) !== owner) throw new Error('This sign-in belongs to another CloudCode window.');
  }

  async start(provider, owner = 0) {
    if (!providers.has(provider)) throw new Error('Unsupported authentication provider.');
    if (this.#children.has(provider) || this.snapshot(provider).status === 'checking') this.assertOwner(provider, owner);
    if (this.#children.has(provider) || this.snapshot(provider).status === 'checking') return this.snapshot(provider);
    this.#owners.set(provider, owner);
    const sessionId = randomUUID();
    this.#publish(provider, { sessionId, owner, status: 'checking', url: '', code: '', errorCode: '', setupUrl: '', needsCode: false, message: 'Checking saved session…' });
    let checked;
    try { checked = await this.check(provider); } catch (error) { if (this.snapshot(provider).sessionId !== sessionId || this.snapshot(provider).status === 'cancelled') return this.snapshot(provider); return this.#publish(provider, { status: 'error', errorCode: error.code || '', setupUrl: error.setupUrl || '', message: error.message }); }
    if (this.snapshot(provider).sessionId !== sessionId || this.snapshot(provider).status === 'cancelled') return this.snapshot(provider);
    if (checked.authenticated) return this.#publish(provider, { status: 'success', message: 'Existing secure session is ready.' });
    const { executable, argsPrefix, cwd, env } = checked.context;
    const args = provider === 'codex' ? ['login', '--device-auth'] : [];
    let child;
    try { child = launchAuthProcess(provider, { executable, argsPrefix, cwd, env }, args, this.#terminalApi); }
    catch (error) { return this.#publish(provider, { status: 'error', message: `Unable to start authentication: ${error.message}` }); }
    this.#children.set(provider, child);
    this.#publish(provider, { status: 'starting', message: `Starting ${provider === 'codex' ? 'Codex' : 'Google Antigravity'} authentication…` });
    let output = '';
    const timeout = setTimeout(() => {
      stopProcess(child, this.#env);
      this.#publish(provider, { status: 'error', message: 'Authentication timed out. Start sign-in again.' });
    }, 5 * 60 * 1000);
    const startupTimeout = setTimeout(() => {
      if (this.#children.get(provider) !== child || this.snapshot(provider).status !== 'starting') return;
      this.#publish(provider, { status: 'error', message: 'The installed CLI did not provide a headless sign-in link. Update the official CLI and retry.' });
      stopProcess(child, this.#env);
    }, 30000);
    let selectedAntigravityLogin = false;
    const read = value => {
      if (this.#children.get(provider) !== child) return;
      output = (output + String(value || '')).slice(-64 * 1024);
      if (provider === 'codex') {
        const parsed = parseCodexDeviceAuth(output);
        if (parsed.url || parsed.code) this.#publish(provider, { status: 'awaiting_user', ...parsed, needsCode: false, message: 'Open the verification page and enter the displayed code.' });
      } else {
        if (this.snapshot(provider).status === 'verifying') {
          if (/invalid_grant|invalid (?:authorization )?code|code (?:has )?expired|authorization (?:failed|denied)/i.test(cleanOutput(value))) {
            this.#clearVerification(provider);
            this.#publish(provider, { status: 'error', needsCode: false, message: 'Google rejected or expired this code. Start a new sign-in attempt.' });
            stopProcess(child, this.#env);
          }
          return;
        }
        if (!selectedAntigravityLogin && shouldSelectAntigravityOAuth(output)) {
          selectedAntigravityLogin = true;
          child.write('\r');
        }
        const parsed = parseAntigravityAuth(output);
        if (parsed.url && ['starting', 'awaiting_user'].includes(this.snapshot(provider).status)) this.#publish(provider, { status: 'awaiting_user', ...parsed, needsCode: /authorization code|enter (?:the )?code|paste (?:the )?code/i.test(cleanOutput(output)), code: '', message: 'Open the Google authorization page, then enter the authorization code here.' });
      }
    };
    child.onData(read);
    child.onError(error => {
      this.#clearVerification(provider);
      clearTimeout(timeout); clearTimeout(startupTimeout);
      if (this.#children.get(provider) !== child) return;
      this.#children.delete(provider);
      this.#publish(provider, { status: 'error', message: `Unable to start authentication: ${error.message}` });
    });
    child.onExit(async code => {
      this.#clearVerification(provider);
      clearTimeout(timeout); clearTimeout(startupTimeout);
      if (this.#children.get(provider) !== child) return;
      this.#children.delete(provider);
      const current = this.snapshot(provider);
      if (current.status === 'cancelled' || current.status === 'success' || current.status === 'error') return;
      if (code === 0) {
        try { const result = await this.check(provider); if (this.snapshot(provider).sessionId === sessionId && this.snapshot(provider).status !== 'cancelled') this.#publish(provider, { status: result.authenticated ? 'success' : 'error', message: result.authenticated ? 'Authentication completed successfully.' : 'The CLI exited without confirming a saved session. Retry sign-in.' }); }
        catch { if (this.snapshot(provider).sessionId === sessionId && this.snapshot(provider).status !== 'cancelled') this.#publish(provider, { status: 'error', message: 'Could not verify the saved session.' }); }
      }
      else this.#publish(provider, { status: 'error', message: `Authentication exited with code ${code}. Retry sign-in or check the installed CLI version.` });
    });
    return this.snapshot(provider);
  }

  #clearVerification(provider) {
    clearTimeout(this.#verificationTimers.get(provider)); this.#verificationTimers.delete(provider);
    clearTimeout(this.#verificationDeadlines.get(provider)); this.#verificationDeadlines.delete(provider);
  }

  async submitAntigravityCode(code, sessionId, owner = 0) {
    this.assertOwner('antigravity', owner);
    if (sessionId !== this.snapshot('antigravity').sessionId) throw new Error('This sign-in attempt expired. Start sign-in again.');
    if (typeof code !== 'string' || !/^[A-Za-z0-9._\/-]{4,2048}$/.test(code.trim())) throw new Error('Enter the authorization code provided by Google.');
    const child = this.#children.get('antigravity');
    if (this.snapshot('antigravity').status !== 'awaiting_user' || !this.snapshot('antigravity').needsCode || !child) throw new Error('No Antigravity authentication is waiting for a code.');
    this.#publish('antigravity', { status: 'verifying', message: 'Verifying the authorization code…' });
    try { child.write(code.trim() + '\r'); }
    catch { this.#publish('antigravity', { status: 'error', message: 'Could not send the code to the CLI. Start sign-in again.' }); stopProcess(child, this.#env); return this.snapshot('antigravity'); }
    const deadline = Date.now() + this.#verificationOptions.timeout;
    this.#verificationDeadlines.set('antigravity', setTimeout(() => {
      if (this.#children.get('antigravity') !== child || this.snapshot('antigravity').status !== 'verifying') return;
      this.#clearVerification('antigravity');
      this.#publish('antigravity', { status: 'error', needsCode: false, message: 'The CLI did not confirm a saved session within 60 seconds. Start a fresh sign-in.' }); stopProcess(child, this.#env);
    }, this.#verificationOptions.timeout));
    const verify = async () => {
      if (this.#children.get('antigravity') !== child || this.snapshot('antigravity').status !== 'verifying') return;
      const result = await this.check('antigravity').catch(() => ({ authenticated: false }));
      if (this.#children.get('antigravity') !== child || this.snapshot('antigravity').status !== 'verifying') return;
      if (result.authenticated) {
        this.#clearVerification('antigravity');
        this.#publish('antigravity', { status: 'success', message: 'Google Antigravity authentication completed successfully.' });
        stopProcess(child, this.#env);
      } else if (Date.now() >= deadline) {
        this.#clearVerification('antigravity');
        this.#publish('antigravity', { status: 'error', message: 'The CLI did not confirm a saved session within 60 seconds. Start a fresh sign-in.' }); stopProcess(child, this.#env);
      } else this.#verificationTimers.set('antigravity', setTimeout(verify, this.#verificationOptions.interval));
    };
    this.#verificationTimers.set('antigravity', setTimeout(verify, this.#verificationOptions.delay));
    return this.snapshot('antigravity');
  }

  openUrl(provider, url) {
    const state = this.snapshot(provider);
    if (!validAuthUrl(provider, url) || !['awaiting_user', 'verifying'].includes(state.status) || !state.url || state.url !== url) throw new Error('This authentication URL is no longer active.');
    return state.url;
  }

  cancel(provider) {
    this.#clearVerification(provider);
    if (!providers.has(provider)) throw new Error('Unsupported authentication provider.');
    const child = this.#children.get(provider);
    if (child) stopProcess(child, this.#env);
    this.#children.delete(provider);
    return this.#publish(provider, { status: 'cancelled', message: 'Authentication cancelled.', url: '', code: '', needsCode: false });
  }

  stopAll() {
    for (const provider of [...this.#children.keys()]) this.cancel(provider);
  }
  cancelOwner(owner) {
    for (const [provider, currentOwner] of this.#owners) if (currentOwner === owner && (this.#children.has(provider) || this.snapshot(provider).status === 'checking')) this.cancel(provider);
  }
}
