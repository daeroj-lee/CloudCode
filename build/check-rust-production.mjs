import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateRustRelease } from './rust-release-gate.mjs';
const manifest = JSON.parse(await readFile(new URL('../rust-migration.json', import.meta.url), 'utf8'));
if (!manifest.productionReady || manifest.pending.length) validateRustRelease(manifest, null, {});
let report;
try { report = JSON.parse(await readFile(new URL('../release/rust-production-verification.json', import.meta.url), 'utf8')); }
catch { throw new Error('No complete Rust production verification report exists. The installed app is unchanged.'); }
const actual = {};
for (const file of Object.keys(report.fileHashes || {})) {
  if (file.startsWith('/') || file.includes('\\') || file.split('/').some(part => part === '..' || part.includes(':'))) throw new Error('Unsafe production verification path.');
  try { actual[file] = createHash('sha256').update(await readFile(new URL('../' + file, import.meta.url))).digest('hex'); } catch { actual[file] = ''; }
}
validateRustRelease(manifest, report, actual);
console.log('Current Rust production artifact and mandatory verification evidence permit promotion.');
