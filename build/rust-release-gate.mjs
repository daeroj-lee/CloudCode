export const requiredRustReleaseChecks = Object.freeze(['application-verification','rust-verification','packaged-startup','data-preservation','rollback','performance','live-provider']);
export function validateRustRelease(manifest, report, actualHashes, now = Date.now()) {
  if (!manifest?.productionReady || !Array.isArray(manifest.pending) || manifest.pending.length) throw new Error('Rust production promotion is blocked. Remaining migration areas: ' + (manifest?.pending || []).join(', '));
  if (!report || report.scope !== 'rust-production' || report.status !== 'passed') throw new Error('A complete Rust production verification report is required. Preview reports cannot authorize installation.');
  const date = Date.parse(report.createdAt);
  if (!Number.isFinite(date) || date > now + 300000 || now - date > 7 * 86400000) throw new Error('Production verification is expired or has an invalid date.');
  for (const check of requiredRustReleaseChecks) if (report.checks?.[check] !== 'passed') throw new Error('Mandatory production check is missing: ' + check);
  if (!report.fileHashes || !Object.keys(report.fileHashes).length || !report.fileHashes['rust-migration.json'] || !report.fileHashes['src-tauri/target/release/cloudcode-rust-preview.exe']) throw new Error('Verification must bind the migration manifest and release executable.');
  for (const [file, hash] of Object.entries(report.fileHashes)) {
    if (!/^[a-f0-9]{64}$/.test(hash) || file.startsWith('/') || file.includes('\\') || file.split('/').some(part => part === '..' || part.includes(':')) || actualHashes[file] !== hash) throw new Error('Verified production file changed or is missing: ' + file);
  }
  return true;
}
