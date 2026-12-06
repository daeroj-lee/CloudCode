import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const privateRoot = path.join(project, '.runtime', 'rust');
const privateCargo = path.join(privateRoot, 'cargo', 'bin');
const env = { CARGO_BUILD_JOBS: '2', ...process.env };
if (existsSync(privateCargo)) {
  env.CARGO_HOME = path.join(privateRoot, 'cargo'); env.RUSTUP_HOME = path.join(privateRoot, 'rustup');
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = privateCargo + path.delimiter + env[pathKey];
}
const [action = 'check', ...extra] = process.argv.slice(2);
// Some package-manager versions consume the script's test-harness separator.
if (action === 'test' && !extra.includes('--')) {
  const index = extra.findIndex(value => ['--ignored', '--nocapture', '--list', '--exact', '--include-ignored'].includes(value));
  if (index >= 0) extra.splice(index, 0, '--');
}
const cargo = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
const args = action === 'test' ? ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--workspace', ...extra]
  : action === 'check' ? ['check', '--manifest-path', 'src-tauri/Cargo.toml', '--workspace', ...extra]
  : action === 'fmt' ? ['fmt', '--manifest-path', 'src-tauri/Cargo.toml', '--all', '--', '--check', ...extra] : null;
const child = args ? spawn(cargo, args, { cwd: project, env, stdio: 'inherit', windowsHide: true, shell: false })
  : spawn(process.execPath, [path.join(project, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), action, ...extra], { cwd: project, env, stdio: 'inherit', windowsHide: true, shell: false });
child.once('error', error => { console.error(`Rust tooling could not start: ${error.message}. Install Rust and the Windows C++ build prerequisites.`); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
