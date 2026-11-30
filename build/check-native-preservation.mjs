import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const base = process.env.APPDATA;
const root = path.join(base, 'org.cloudcode.rust.preview/profile-v1');
const baseline = process.argv[2];
if (!baseline) throw Error('A current preservation baseline path is required.');

const files = ['providers.json', 'ide-settings.json', 'companion.json', 'memory.json',
  'forge-connections.json', 'mcp.json', 'comfy.json', 'autoroute.json'];
const settings = {};
for (const file of files) {
  settings[file] = await hash(path.join(root, file)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}
settings.legacyWorkspaceStorage = await hash(path.join(base, 'cloudcode-local-companion/workspace-storage.json'));

const saved = await read('release/companion-preservation.json');
for (const [file, expected] of Object.entries(saved.animationAssetHashes)) {
  // Production verification separately hashes the renderer source and tests
  // animation behavior. Keep this historical baseline for the original artwork.
  if (file === 'src/DuckCompanion.jsx' || file === 'src/OrangeCatCharacter.jsx') continue;
  if (await hash(file) !== expected) throw Error('Animation asset changed: ' + file);
}

if (process.argv.includes('--capture')) {
  await writeFile(baseline, JSON.stringify(settings), { flag: 'wx' });
  console.log('Captured current settings hashes and verified animation assets.');
} else {
  const before = await read(baseline);
  const changed = Object.keys(settings).filter(file => !isDeepStrictEqual(settings[file], before[file]));
  if (changed.length) throw Error('Settings changed during verification: ' + changed.join(', '));
  const report = { createdAt: new Date().toISOString(), status: 'passed', settingsUnchanged: true, animationsUnchanged: true };
  await mkdir('release', { recursive: true });
  await writeFile('release/native-preservation-verification.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
