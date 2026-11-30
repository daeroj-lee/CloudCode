import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const executable = process.argv[2];
assert.ok(executable && path.isAbsolute(executable), 'Pass the absolute packaged CloudCode executable path.');
const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-packaged-smoke-'));
const health = path.join(root, 'health.json');
const profile = path.join(root, 'profile');
const child = spawn(executable, [`--cloudcode-health-check=${health}`, `--user-data-dir=${profile}`], { stdio: 'ignore', windowsHide: true, shell: false });
try {
  const deadline = Date.now() + 45_000;
  let result;
  while (Date.now() < deadline) {
    try { result = JSON.parse(await readFile(health, 'utf8')); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  assert.equal(result?.ok, true, 'The packaged app did not report a successful renderer startup.');
  assert.equal(typeof result.version, 'string');
  process.stdout.write(`Packaged CloudCode ${result.version} started successfully.\n`);
} finally {
  if (child.exitCode === null && !child.killed) child.kill();
  if (child.exitCode === null) await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 10_000))
  ]);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
