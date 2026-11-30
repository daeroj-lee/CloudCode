import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { validAlias } from './hosts.mjs';

export const sshExecutable = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';

export function sshArguments(alias, language) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  const command = language === undefined ? 'echo CLOUDCODE_CONNECTED'
    : language === 'python' ? 'python3 -' : language === 'javascript' ? 'node -' : null;
  if (!command) throw new Error('Only Python and JavaScript execution is supported.');
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', alias, command];
}

export function persistentSshArguments(alias) {
  if (!validAlias(alias)) throw new Error('Invalid SSH alias.');
  return ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=no', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', alias];
}

export function createSshConnectionManager({ spawnImpl = spawn, readyDelay = 900 } = {}) {
  const sessions = new Map();
  const terminate = child => {
    if (!child?.pid) return;
    if (process.platform === 'win32') {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    }
  };
  return {
    status: () => [...sessions.keys()],
    async connect(alias) {
      if (sessions.has(alias)) return { alias, connected: true, reused: true };
      const child = spawnImpl(sshExecutable, persistentSshArguments(alias), {
        shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' }
      });
      let stderr = '';
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on?.('data', value => { if (Buffer.byteLength(stderr) < 16 * 1024) stderr += value; });
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error); else resolve();
        };
        const timer = setTimeout(() => finish(), readyDelay);
        child.once('error', () => finish(new Error('Cannot start the system OpenSSH client.')));
        child.once('close', code => finish(new Error((stderr.trim() || `SSH connection closed with exit code ${code}.`).slice(0, 1000))));
      });
      sessions.set(alias, child);
      child.once('close', () => sessions.delete(alias));
      return { alias, connected: true, reused: false };
    },
    disconnect(alias) {
      const child = sessions.get(alias);
      if (!child) return { alias, connected: false };
      sessions.delete(alias);
      terminate(child);
      return { alias, connected: false };
    },
    closeAll() {
      for (const child of sessions.values()) terminate(child);
      sessions.clear();
    }
  };
}

export function runSsh(alias, language, source = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(sshExecutable, sshArguments(alias, language), {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' }
    });
    let stdout = '', stderr = '', size = 0, stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (process.platform === 'win32' && child.pid) {
        execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    };
    const timer = setTimeout(stop, 30000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => { size += Buffer.byteLength(value); if (size > 256 * 1024) stop(); else stdout += value; });
    child.stderr.on('data', value => { size += Buffer.byteLength(value); if (size > 256 * 1024) stop(); else stderr += value; });
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new Error('Cannot start the system OpenSSH client.')); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, stopped }); });
    child.stdin.end(source);
  });
}
