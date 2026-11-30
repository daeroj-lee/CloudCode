import path from 'node:path';
import { spawn } from 'node:child_process';

const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const quotePowerShell = value => `'${String(value).replaceAll("'", "''")}'`;

export function interactiveCliArguments(executable, args = []) {
  if (typeof executable !== 'string' || !executable.trim() || !Array.isArray(args)
    || args.some(value => typeof value !== 'string' || /[\0\r\n]/.test(value))) throw new Error('Invalid interactive CLI command.');
  const command = `& ${quotePowerShell(executable)}${args.map(value => ` ${quotePowerShell(value)}`).join('')}`;
  return ['-NoLogo', '-NoProfile', '-NoExit', '-Command', command];
}

export function interactiveCliLaunchArguments(executable, args, cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Interactive CLI working directory must be absolute.');
  const inner = interactiveCliArguments(executable, args);
  const argumentList = inner.map(quotePowerShell).join(', ');
  const command = `$process = Start-Process -FilePath ${quotePowerShell(powershell)} -ArgumentList @(${argumentList}) -WorkingDirectory ${quotePowerShell(cwd)} -PassThru; if (-not $process) { exit 1 }`;
  return ['-NoProfile', '-NonInteractive', '-Command', command];
}

export function launchInteractiveCli({ executable, args = [], cwd, env = process.env }, spawnImpl = spawn) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Interactive provider sign-in currently requires Windows.'));
  return new Promise((resolve, reject) => {
    const child = spawnImpl(powershell, interactiveCliLaunchArguments(executable, args, cwd), {
      cwd, env, windowsHide: true, stdio: 'ignore', shell: false
    });
    child.once('error', () => reject(new Error('Could not open the provider sign-in terminal.')));
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Could not open the provider sign-in terminal.')));
  });
}
