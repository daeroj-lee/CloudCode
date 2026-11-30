import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../desktop/atomic-json.mjs';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
const updateRoot = path.join(process.env.APPDATA || '', 'cloudcode-local-companion', 'updates');
if (!path.isAbsolute(updateRoot)) throw new Error('CloudCode update storage could not be resolved.');
const temporaryOutput = path.join(project, 'release', 'candidate-temp');
const unpacked = path.join(temporaryOutput, 'win-arm64-unpacked');
const command = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'pnpm';
const checks = [];

async function run(name, args) {
  const commandArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm.cmd', ...args] : args;
  process.stdout.write(`\n[${name}] pnpm ${args.join(' ')}\n`);
  await new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd: project, stdio: 'inherit', shell: false, windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${name} failed with exit code ${code}.`)));
  });
  checks.push(name);
}

async function inventory(root, current = root) {
  const result = [];
  for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) result.push(...await inventory(root, absolute));
    else if (entry.isFile()) {
      const bytes = await readFile(absolute);
      result.push({ path: path.relative(root, absolute).replaceAll('\\', '/'), size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') });
    } else throw new Error('Packaged candidates cannot contain links or special files.');
  }
  return result;
}

await rm(temporaryOutput, { recursive: true, force: true });
await run('lint', ['lint']);
await run('typecheck', ['typecheck']);
await run('unit tests', ['test']);
await run('production build', ['build']);
await run('desktop smoke', ['smoke:desktop']);
await run('Windows unpacked build', ['exec', 'electron-builder', '--win', 'dir', `--config.directories.output=${path.relative(project, temporaryOutput)}`]);
await run('packaged startup smoke', ['exec', 'node', 'build/smoke-packaged.mjs', path.join(unpacked, 'CloudCode Local.exe')]);
await run('live Autoroute tool check', ['exec', 'node', 'build/check-autoroute-route.mjs']);

const sourceFiles = await inventory(unpacked);
const buildId = createHash('sha256').update(JSON.stringify({ version: packageJson.version, files: sourceFiles })).digest('hex').slice(0, 16);
writeJsonAtomic(path.join(unpacked, 'cloudcode-build.json'), { buildId, version: packageJson.version });
const candidateDir = path.join(updateRoot, 'candidates', buildId);
await rm(candidateDir, { recursive: true, force: true });
await mkdir(path.dirname(candidateDir), { recursive: true });
await cp(unpacked, candidateDir, { recursive: true, force: true });
const files = await inventory(candidateDir);
let storage = {};
try { storage = JSON.parse(await readFile(path.join(path.dirname(updateRoot), 'workspace-storage.json'), 'utf8')); } catch { /* Default route applies. */ }
const route = process.env.CLOUDCODE_AUTOROUTE_MODEL || storage['cloudcode-autoroute-model'] || 'auto/coding:free';
const manifest = { schema: 1, buildId, version: packageJson.version, createdAt: new Date().toISOString(), candidateDir, route, checks, files };
await mkdir(updateRoot, { recursive: true });
writeJsonAtomic(path.join(updateRoot, 'candidate.json'), manifest);
await rm(temporaryOutput, { recursive: true, force: true });
process.stdout.write(`\nVerified candidate ${buildId} is ready for one-click promotion.\n`);
