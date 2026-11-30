import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stageWorkspaceAttachments } from '../desktop/workspace-attachments.mjs';

test('stages small files, large references, and directories inside a local workspace', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-attachment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const source = path.join(root, 'source');
  await mkdir(workspace); await mkdir(path.join(source, 'folder'), { recursive: true });
  await writeFile(path.join(source, 'small.txt'), 'small context');
  await writeFile(path.join(source, 'large.txt'), Buffer.alloc(128 * 1024 + 1, 65));
  await writeFile(path.join(source, 'folder', 'nested.txt'), 'nested');
  const result = await stageWorkspaceAttachments({ workspace: { kind: 'local', path: workspace },
    selectedPaths: [path.join(source, 'small.txt'), path.join(source, 'large.txt'), path.join(source, 'folder')] });
  assert.equal(result.references.length, 3);
  assert.equal(result.references[0].content, 'small context');
  assert.equal(result.references[1].content, undefined);
  assert.equal(result.references[2].type, 'directory');
  assert.equal(await readFile(path.join(workspace, result.references[2].path, 'nested.txt'), 'utf8'), 'nested');
});

