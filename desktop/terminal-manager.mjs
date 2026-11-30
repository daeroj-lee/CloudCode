import { validAlias } from '../server/hosts.mjs';
import { sshExecutable as systemSshExecutable } from '../server/ssh.mjs';

export function interactiveSshArguments(alias, allowForwardings = false) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  return ['-tt',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    '-o', `ClearAllForwardings=${allowForwardings ? 'no' : 'yes'}`,
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    alias];
}

function validTerminalId(value) {
  return typeof value === 'string' && /^terminal-[1-9][0-9]{0,3}$/.test(value);
}

export class TerminalManager {
  #windows = new Map();
  #pty;
  #localExecutable;
  #sshExecutable;
  #cwd;
  #env;
  #emitData;
  #emitState;
  #emitExit;
  #closing = new Set();

  constructor({ pty, localExecutable, sshExecutable = systemSshExecutable, cwd, env = process.env,
    emitData = () => {}, emitState = () => {}, emitExit = () => {} }) {
    if (!pty?.spawn || !localExecutable || !cwd) throw new Error('Terminal manager requires PTY, shell, and working directory configuration.');
    this.#pty = pty;
    this.#localExecutable = localExecutable;
    this.#sshExecutable = sshExecutable;
    this.#cwd = cwd;
    this.#env = env;
    this.#emitData = emitData;
    this.#emitState = emitState;
    this.#emitExit = emitExit;
  }

  #window(id, create = false) {
    let state = this.#windows.get(id);
    if (!state && create) {
      state = { activeId: '', nextId: 1, sessions: new Map() };
      this.#windows.set(id, state);
    }
    return state;
  }

  #terminalId(id, requested = '') {
    const state = this.#window(id, true);
    if (requested) {
      if (!validTerminalId(requested)) throw new Error('Invalid terminal tab identifier.');
      state.nextId = Math.max(state.nextId, Number(requested.slice('terminal-'.length)) + 1);
      return requested;
    }
    if (state.activeId) return state.activeId;
    const terminalId = `terminal-${state.nextId++}`;
    state.activeId = terminalId;
    return terminalId;
  }

  activeId(id) {
    return this.#window(id)?.activeId || '';
  }

  list(id) {
    const state = this.#window(id);
    if (!state) return [];
    return [...state.sessions.keys()].map(terminalId => this.snapshot(id, terminalId));
  }

  snapshot(id, requested = '') {
    const state = this.#window(id);
    const terminalId = requested || state?.activeId || '';
    const session = state?.sessions.get(terminalId);
    return session
      ? { terminalId, backend: session.backend, alias: session.alias, cols: session.cols, rows: session.rows }
      : { terminalId, backend: 'stopped', alias: '', cols: 100, rows: 28 };
  }

  activate(id, terminalId) {
    const state = this.#window(id);
    if (!state?.sessions.has(terminalId)) throw new Error('Terminal tab no longer exists.');
    state.activeId = terminalId;
    return this.snapshot(id, terminalId);
  }

  #stop(session) {
    if (!session) return;
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    this.#closing.add(pending);
    let subscription;
    const timer = setTimeout(() => { subscription?.dispose?.(); finish(); }, 4000);
    timer.unref?.();
    pending.then(() => { clearTimeout(timer); this.#closing.delete(pending); });
    subscription = session.pty.onExit(() => { subscription?.dispose?.(); finish(); });
    try { session.pty.kill(); }
    catch { subscription?.dispose?.(); finish(); }
  }

  #replace(id, requested, backend, executable, args, alias = '', reason = '') {
    const state = this.#window(id, true);
    const terminalId = this.#terminalId(id, requested);
    const previous = state.sessions.get(terminalId);
    const cols = previous?.cols || 100;
    const rows = previous?.rows || 28;
    state.sessions.delete(terminalId);
    this.#stop(previous);

    const terminal = this.#pty.spawn(executable, args, {
      name: 'xterm-256color', cols, rows, cwd: this.#cwd,
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
      env: { ...this.#env, TERM: 'xterm-256color', HOMEBREW_NO_INTERACTIVE: '1', DEBIAN_FRONTEND: 'noninteractive', CI: '1' }
    });
    const session = { backend, alias, cols, rows, pty: terminal };
    state.sessions.set(terminalId, session);
    state.activeId ||= terminalId;
    terminal.onData(data => {
      if (this.#window(id)?.sessions.get(terminalId)?.pty !== terminal) return;
      this.#emitData(id, terminalId, data);
    });
    terminal.onExit(({ exitCode }) => {
      const currentWindow = this.#window(id);
      if (currentWindow?.sessions.get(terminalId)?.pty !== terminal) return;
      currentWindow.sessions.delete(terminalId);
      if (backend === 'ssh') {
        this.#emitState(id, terminalId, { backend: 'local', alias: '', reason: 'remote-exit', exitCode });
        this.startLocal(id, 'remote-exit', terminalId);
      } else {
        this.#emitState(id, terminalId, { backend: 'stopped', alias: '', reason: 'local-exit', exitCode });
        this.#emitExit(id, terminalId, exitCode);
      }
    });
    const value = { terminalId, backend, alias, reason, cols, rows };
    this.#emitState(id, terminalId, value);
    return value;
  }

  startLocal(id, reason = 'start', requested = '') {
    const terminalId = this.#terminalId(id, requested);
    const current = this.#window(id)?.sessions.get(terminalId);
    if (current?.backend === 'local' && reason === 'start') return this.snapshot(id, terminalId);
    return this.#replace(id, terminalId, 'local', this.#localExecutable, ['-NoLogo', '-NoProfile'], '', reason);
  }

  create(id) {
    const state = this.#window(id, true);
    if (state.sessions.size >= 12) throw new Error('A CloudCode window supports at most 12 terminal tabs.');
    const terminalId = `terminal-${state.nextId++}`;
    state.activeId = terminalId;
    return this.startLocal(id, 'new-tab', terminalId);
  }

  connectSsh(id, alias, requested = '', allowForwardings = false) {
    const terminalId = this.#terminalId(id, requested);
    const args = interactiveSshArguments(alias, allowForwardings);
    try { return this.#replace(id, terminalId, 'ssh', this.#sshExecutable, args, alias, 'connect'); }
    catch (error) {
      this.startLocal(id, 'ssh-start-failed', terminalId);
      throw error;
    }
  }

  disconnectSsh(id, alias, requested = '') {
    const terminalId = this.#terminalId(id, requested);
    const current = this.#window(id)?.sessions.get(terminalId);
    if (!current || current.backend !== 'ssh') return this.startLocal(id, 'disconnect', terminalId);
    if (alias && current.alias !== alias) throw new Error('The requested SSH host is not active in this terminal.');
    return this.startLocal(id, 'disconnect', terminalId);
  }

  write(id, value, requested = '') {
    if (typeof value !== 'string' || !value.length || Buffer.byteLength(value, 'utf8') > 16 * 1024) throw new Error('Invalid terminal input.');
    const terminalId = this.#terminalId(id, requested);
    const session = this.#window(id)?.sessions.get(terminalId);
    if (!session) throw new Error('Start the terminal first.');
    session.pty.write(value);
    return this.snapshot(id, terminalId);
  }

  resize(id, cols, rows, requested = '') {
    if (![cols, rows].every(value => Number.isInteger(value) && value >= 10 && value <= 500)) throw new Error('Invalid terminal size.');
    const terminalId = this.#terminalId(id, requested);
    const session = this.#window(id)?.sessions.get(terminalId);
    if (!session) return this.snapshot(id, terminalId);
    session.cols = cols;
    session.rows = rows;
    session.pty.resize(cols, rows);
    return this.snapshot(id, terminalId);
  }

  closeTerminal(id, terminalId) {
    const state = this.#window(id);
    if (!state?.sessions.has(terminalId)) throw new Error('Terminal tab no longer exists.');
    const session = state.sessions.get(terminalId);
    state.sessions.delete(terminalId);
    this.#stop(session);
    if (state.activeId === terminalId) state.activeId = state.sessions.keys().next().value || '';
    if (!state.sessions.size) return { closedId: terminalId, activeId: this.create(id).terminalId, tabs: this.list(id) };
    return { closedId: terminalId, activeId: state.activeId, tabs: this.list(id) };
  }

  closeWindow(id) {
    const state = this.#window(id);
    this.#windows.delete(id);
    for (const session of state?.sessions.values() || []) {
      this.#stop(session);
    }
  }

  close(id) {
    this.closeWindow(id);
  }

  closeAll() {
    for (const id of [...this.#windows.keys()]) this.closeWindow(id);
    return Promise.all([...this.#closing]);
  }
}
