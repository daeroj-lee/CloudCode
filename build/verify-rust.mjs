import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const completed = [];
for (const script of ['lint', 'typecheck', 'rust:fmt', 'rust:test', 'rust:test:remote-clone', 'rust:check', 'rust:smoke:ui', 'rust:smoke:forge', 'rust:smoke:routing', 'rust:smoke:source', 'rust:smoke:tasks', 'rust:smoke:mcp', 'rust:smoke:comfy', 'rust:smoke:companion', 'rust:smoke:images', 'rust:build:debug', 'rust:smoke:git-helper', 'rust:smoke:rebase', 'rust:smoke:native', 'rust:smoke:update']) {
  console.log(`\n[Rust preview verification] ${script}`);
  const executable = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'pnpm';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm.cmd', script] : [script];
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: project, shell: false, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${script} failed. Later checks were not run; an older binary is not considered verified.`)));
  });
  completed.push(script);
}
await mkdir(path.join(project, 'release'), { recursive: true });
await writeFile(path.join(project, 'release/rust-preview-verification.json'), JSON.stringify({ createdAt: new Date().toISOString(), scope: 'Native Rust execution preview only. Not a production migration or installation candidate.', checks: completed }, null, 2));
console.log('Rust native execution preview checks passed. Production promotion remains disabled.');
