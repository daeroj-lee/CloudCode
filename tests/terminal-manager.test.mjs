import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TerminalManager, interactiveSshArguments } from '../desktop/terminal-manager.mjs';

class FakeTerminal extends EventEmitter {
  writes = [];
  killed = false;
  onData(callback) { this.on('data', callback); }
  onExit(callback) { this.on('exit', callback); }
  write(value) { this.writes.push(value); }
  resize(cols, rows) { this.size = { cols, rows }; }
  kill() { this.killed = true; }
}

function fixture() {
  const spawns = [];
  const states = [];
  const data = [];
  const pty = { spawn(executable, args, options) {
    const terminal = new FakeTerminal();
    spawns.push({ executable, args, options, terminal });
    return terminal;
  } };
  const manager = new TerminalManager({ pty, localExecutable: 'powershell.exe', sshExecutable: 'ssh.exe', cwd: 'C:\\Users\\test',
    emitData: (id, terminalId, value) => data.push({ id, terminalId, value }), emitState: (id, terminalId, state) => states.push({ id, terminalId, ...state }) });
  return { manager, spawns, states, data };
}

test('switches a terminal from local PowerShell to an interactive OpenSSH PTY', () => {
  const { manager, spawns, states, data } = fixture();
  manager.startLocal(7);
  const local = spawns[0].terminal;
  manager.resize(7, 120, 40);
  manager.connectSsh(7, 'mini');

  assert.equal(local.killed, true);
  assert.equal(spawns[1].executable, 'ssh.exe');
  assert.equal(spawns[1].options.name, 'xterm-256color');
  assert.equal(spawns[1].options.cols, 120);
  assert.equal(spawns[1].options.env.HOMEBREW_NO_INTERACTIVE, '1');
  assert.equal(spawns[1].options.env.DEBIAN_FRONTEND, 'noninteractive');
  assert.equal(spawns[1].args.at(-1), 'mini');
  assert.ok(spawns[1].args.includes('-tt'));
  assert.equal(states.at(-1).backend, 'ssh');

  manager.write(7, 'pwd\r');
  assert.deepEqual(spawns[1].terminal.writes, ['pwd\r']);
  spawns[1].terminal.emit('data', 'user@mini:~$ ');
  assert.deepEqual(data.at(-1), { id: 7, terminalId: 'terminal-1', value: 'user@mini:~$ ' });
});

test('restores local PowerShell after remote exit or explicit disconnect', () => {
  const { manager, spawns, states } = fixture();
  manager.startLocal(8);
  manager.connectSsh(8, 'mini');
  spawns[1].terminal.emit('exit', { exitCode: 255 });
  assert.equal(spawns[2].executable, 'powershell.exe');
  assert.equal(manager.snapshot(8).backend, 'local');
  assert.equal(states.some(state => state.reason === 'remote-exit'), true);

  manager.connectSsh(8, 'mini');
  manager.disconnectSsh(8, 'mini');
  assert.equal(spawns.at(-1).executable, 'powershell.exe');
  assert.equal(manager.snapshot(8).backend, 'local');
});

test('interactive SSH arguments reuse the alias while preventing option injection', () => {
  const args = interactiveSshArguments('mini');
  for (const option of ['-tt', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes']) assert.ok(args.includes(option));
  assert.equal(args.at(-1), 'mini');
  assert.ok(interactiveSshArguments('mini', true).includes('ClearAllForwardings=no'));
  assert.throws(() => interactiveSshArguments('-oProxyCommand=bad'));
});

test('restores PowerShell when the SSH PTY cannot be started', () => {
  const terminals = [];
  let calls = 0;
  const pty = { spawn(executable) {
    calls += 1;
    if (executable === 'ssh.exe') throw new Error('spawn failed');
    const terminal = new FakeTerminal();
    terminals.push(terminal);
    return terminal;
  } };
  const manager = new TerminalManager({ pty, localExecutable: 'powershell.exe', sshExecutable: 'ssh.exe', cwd: 'C:\\Users\\test' });
  manager.startLocal(9);
  assert.throws(() => manager.connectSsh(9, 'mini'), /spawn failed/);
  assert.equal(manager.snapshot(9).backend, 'local');
  assert.equal(calls, 3);
});

test('keeps independent PTYs for multiple terminal tabs in one window', () => {
  const { manager, spawns } = fixture();
  const first = manager.startLocal(10);
  const second = manager.create(10);
  assert.equal(first.terminalId, 'terminal-1');
  assert.equal(second.terminalId, 'terminal-2');
  assert.equal(manager.activeId(10), 'terminal-2');
  assert.equal(spawns.length, 2);

  manager.write(10, 'second\r');
  manager.activate(10, 'terminal-1');
  manager.write(10, 'first\r');
  assert.deepEqual(spawns[0].terminal.writes, ['first\r']);
  assert.deepEqual(spawns[1].terminal.writes, ['second\r']);

  const closed = manager.closeTerminal(10, 'terminal-2');
  assert.equal(spawns[1].terminal.killed, true);
  assert.equal(spawns[0].terminal.killed, false);
  assert.equal(closed.activeId, 'terminal-1');
  assert.deepEqual(manager.list(10).map(tab => tab.terminalId), ['terminal-1']);
});

test('allocates a new id after the renderer starts the first named terminal tab', () => {
  const { manager, spawns } = fixture();
  manager.startLocal(11, 'start', 'terminal-1');
  const second = manager.create(11);
  assert.equal(second.terminalId, 'terminal-2');
  assert.equal(spawns[0].terminal.killed, false);
  assert.equal(spawns.length, 2);
});

test('app shutdown waits for closed terminal sessions to release their native resources', async () => {
  const { manager, spawns } = fixture();
  manager.startLocal(12);
  manager.create(12);
  manager.closeTerminal(12, 'terminal-2');
  let finished = false;
  const shutdown = manager.closeAll().then(() => { finished = true; });
  await Promise.resolve();
  assert.equal(finished, false);
  spawns[0].terminal.emit('exit', { exitCode: 0 });
  spawns[1].terminal.emit('exit', { exitCode: 0 });
  await shutdown;
  assert.equal(finished, true);
  assert.deepEqual(manager.list(12), []);
});

