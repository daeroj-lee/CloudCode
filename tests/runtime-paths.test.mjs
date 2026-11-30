import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { providerRuntimePath } from '../server/runtime-paths.mjs';

test('packaged providers use the configured writable runtime directory', () => {
  const base = path.resolve('C:\\Users\\Example\\AppData\\Roaming\\CloudCode Local\\runtime');
  assert.equal(providerRuntimePath('codex', { CLOUDCODE_RUNTIME_DIR: base }), path.join(base, 'codex'));
  assert.equal(providerRuntimePath('antigravity', { CLOUDCODE_RUNTIME_DIR: base }), path.join(base, 'antigravity'));
});

test('provider runtime paths reject traversal and relative configured directories', () => {
  assert.throws(() => providerRuntimePath('../codex', { CLOUDCODE_RUNTIME_DIR: path.resolve('runtime') }), /Invalid provider/);
  assert.throws(() => providerRuntimePath('codex', { CLOUDCODE_RUNTIME_DIR: 'relative-runtime' }), /absolute path/);
});
