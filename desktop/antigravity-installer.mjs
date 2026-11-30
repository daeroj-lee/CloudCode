import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveCli } from '../server/cli-resolver.mjs';

export const antigravityInstallerUrl = 'https://antigravity.google/cli/install.ps1';
const maximumScriptBytes = 2 * 1024 * 1024;

function runInstaller(script, env, spawnImpl = spawn) {
  const powershell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawnImpl(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env }
    });
    let output = '';
    const append = value => { output = (output + String(value || '')).slice(-64 * 1024); };
    child.stdout?.on?.('data', append); child.stderr?.on?.('data', append);
    const timer = setTimeout(() => { child.kill(); reject(new Error('Antigravity installation timed out after five minutes.')); }, 5 * 60 * 1000);
    child.once('error', error => { clearTimeout(timer); reject(new Error(`Could not start the official installer: ${error.message}`)); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(output.trim() || `The official Antigravity installer exited with code ${code}.`));
    });
  });
}

export async function installAntigravityCli({ env = process.env, fetchImpl = fetch, spawnImpl = spawn, temporaryRoot = os.tmpdir() } = {}) {
  if (process.platform !== 'win32' && spawnImpl === spawn) throw new Error('The in-app Antigravity installer currently supports Windows only.');
  const response = await fetchImpl(antigravityInstallerUrl, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Google's installer download failed with HTTP ${response.status}.`);
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > maximumScriptBytes) throw new Error('Google\'s installer response is unexpectedly large.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maximumScriptBytes) throw new Error('Google\'s installer response is invalid.');
  const text = bytes.toString('utf8');
  if (!/agy|antigravity/i.test(text) || bytes.includes(0)) throw new Error('Google\'s installer response is not a valid PowerShell script.');
  const directory = path.join(temporaryRoot, `cloudcode-antigravity-${randomUUID()}`);
  const script = path.join(directory, 'install.ps1');
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(script, bytes, { mode: 0o600 });
    const output = await runInstaller(script, env, spawnImpl);
    const resolved = await resolveCli('antigravity', env);
    return { installed: true, executable: resolved.executable, output: output.slice(-2000) };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

