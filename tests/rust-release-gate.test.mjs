import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRustRelease, requiredRustReleaseChecks } from '../build/rust-release-gate.mjs';
const hash = 'a'.repeat(64);
const fixture = () => ({ scope: 'rust-production', status: 'passed', createdAt: new Date().toISOString(), checks: Object.fromEntries(requiredRustReleaseChecks.map(check => [check, 'passed'])), fileHashes: { 'rust-migration.json': hash, 'src-tauri/target/release/cloudcode-rust-preview.exe': hash } });
test('Rust update gate rejects unfinished migration and preview evidence', () => {
  assert.throws(() => validateRustRelease({ productionReady: false, pending: [] }, fixture(), {}), /blocked/);
  assert.throws(() => validateRustRelease({ productionReady: true, pending: ['data-import'] }, fixture(), {}), /blocked/);
  assert.throws(() => validateRustRelease({ productionReady: true, pending: [] }, { scope: 'preview' }, {}), /Preview/);
});
test('Rust update gate requires every check and matching current artifacts', () => {
  const report = fixture(), manifest = { productionReady: true, pending: [] };
  assert.equal(validateRustRelease(manifest, report, report.fileHashes), true);
  assert.throws(() => validateRustRelease(manifest, report, {}), /changed/);
  delete report.checks.rollback;
  assert.throws(() => validateRustRelease(manifest, report, report.fileHashes), /rollback/);
});
test('Rust update gate rejects expired evidence and unsafe paths', () => {
  const report = fixture(), manifest = { productionReady: true, pending: [] };
  report.createdAt = '2000-01-01T00:00:00Z';
  assert.throws(() => validateRustRelease(manifest, report, report.fileHashes), /expired/);
  report.createdAt = new Date().toISOString(); report.fileHashes['../outside'] = hash;
  assert.throws(() => validateRustRelease(manifest, report, report.fileHashes), /changed/);
});
