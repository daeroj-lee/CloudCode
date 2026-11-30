import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readSelectedLocalItems } from '../desktop/local-import.mjs';

test('imports selected text files and recursively names folder files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'README.md'), '# Project');
  await writeFile(path.join(root, 'src', 'app.js'), 'console.log("ready");');
  const result = await readSelectedLocalItems([root]);
  assert.deepEqual(result.entries.map(entry => entry.name), ['README.md', path.join('src', 'app.js')]);
  assert.match(result.entries[1].content, /ready/);
});

test('skips binary and oversized selected files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'binary.dat'), Buffer.from([1, 0, 2]));
  await writeFile(path.join(root, 'large.txt'), Buffer.alloc(1024 * 1024 + 1, 65));
  const result = await readSelectedLocalItems([root]);
  assert.equal(result.entries.length, 0);
  assert.equal(result.skipped.length, 2);
});
