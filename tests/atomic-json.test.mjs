import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../desktop/atomic-json.mjs';

test('settings saves replace the file atomically and failed serialization preserves the last settings', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'settings.json');
  writeJsonAtomic(file, { agent: 'reviewer' });
  assert.throws(() => writeJsonAtomic(file, { agent: 'x'.repeat(100) }, 16), /storage limit/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { agent: 'reviewer' });
  writeJsonAtomic(file, { agent: 'frontend' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { agent: 'frontend' });
  assert.deepEqual(readdirSync(root), ['settings.json']);
});
