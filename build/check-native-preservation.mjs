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

// Golden fingerprints for the shipped animation artwork.
const animationAssetHashes = {
  'src/assets/orange-cat-eating.png': 'b8ab4ed1cc195e981bca8cf1d77d0ea807eb33a9c4ac915080d565a8dbf54dc7',
  'src/assets/orange-cat-fixing.png': '14174880f85d439c88e581bfabfea2750ac2b0628272c0f654120beb69edbcd5',
  'src/assets/orange-cat-inspecting.png': '7c0b4f01ee926a791d3da12e1cb941a22874447c4bff8c24253819e0798c0876',
  'src/assets/orange-cat-reading.png': '68bf0211580ea7fe63fdbced0ed682f74365403da3a45528f33d9ca05cc4aa7d',
  'src/assets/orange-cat-sticker.png': '9e8b8a34d09dd5dde631c60ab036350b6e0a621396fdf8ccf91a30d99603c513',
  'src/assets/orange-cat-typing.png': 'b548358159b0e5d932b64ed4226b3b23fa87b3cab9882bdb5a0e7578e7743f22',
};
for (const [file, expected] of Object.entries(animationAssetHashes)) {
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
