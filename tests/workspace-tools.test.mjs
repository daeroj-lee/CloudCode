import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceToolService } from '../desktop/workspace-tools.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-workspace-'));
  const terminalManager = { snapshot: () => ({ backend: 'local', alias: '' }) };
  const commandExecution = { execute: async () => assert.fail('Local file tools must use the filesystem directly.') };
  const workspace = { id: 'default', kind: 'local', host: '', path: root };
  return { root, service: new WorkspaceToolService({ getWorkspace: () => workspace, terminalManager, commandExecution }) };
}

test('workspace tools list, read, search, write, and replace inside a local root', async t => {
  const { root, service } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'app.txt'), 'hello world\nsecond line', 'utf8');
  const approvals = [];
  const approve = async request => { approvals.push(request); return true; };
  assert.equal((await service.run(1, 'default', 'read_file', { path: 'src/app.txt' }, approve)).content, 'hello world\nsecond line');
  assert.equal((await service.run(1, 'default', 'list_directory', { path: '.', recursive: true }, approve)).entries[1].path, 'src/app.txt');
  assert.equal((await service.run(1, 'default', 'search_files', { query: 'second' }, approve)).matches[0].line, 2);
  await service.run(1, 'default', 'write_file', { path: 'src/new.txt', content: 'before' }, approve);
  await service.run(1, 'default', 'replace_in_file', { path: 'src/new.txt', old_text: 'before', new_text: 'after' }, approve);
  assert.equal(await readFile(path.join(root, 'src', 'new.txt'), 'utf8'), 'after');
  await service.deletePath(1, 'default', 'src/new.txt');
  await assert.rejects(readFile(path.join(root, 'src', 'new.txt')), /ENOENT/);
  assert.deepEqual(approvals.map(item => item.action), ['read_file', 'list_directory', 'search_files', 'write_file', 'replace_in_file']);
});

test('Explorer deletion cannot remove the workspace root', async t => {
  const { root, service } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(service.deletePath(1, 'default', '.'), /Choose a file inside/);
});

test('file writes cannot follow a junction outside the workspace or create external parent folders', async t => {
  const { root, service } = await fixture();
  const external = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-external-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(external, { recursive: true, force: true }));
  await symlink(external, path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await symlink(path.join(external, 'missing'), path.join(root, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(external, 'keep.txt'), 'unchanged');
  await assert.rejects(service.run(1, 'default', 'write_file', { path: 'outside/keep.txt', content: 'changed' }), /outside the active workspace/);
  await assert.rejects(service.run(1, 'default', 'write_file', { path: 'outside/nested/new.txt', content: 'changed' }), /outside the active workspace/);
  await assert.rejects(service.run(1, 'default', 'write_file', { path: 'dangling/new.txt', content: 'changed' }), /unresolved workspace link/);
  assert.equal(await readFile(path.join(external, 'keep.txt'), 'utf8'), 'unchanged');
  await assert.rejects(readFile(path.join(external, 'nested', 'new.txt')), /ENOENT/);
});

test('workspace tools reject path traversal and rejected writes do not modify files', async t => {
  const { root, service } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(service.run(1, 'default', 'read_file', { path: '../secret.txt' }), /parent-directory/);
  const result = await service.run(1, 'default', 'write_file', { path: 'blocked.txt', content: 'no' }, async () => false);
  assert.equal(result.status, 'rejected');
  await assert.rejects(readFile(path.join(root, 'blocked.txt')), /ENOENT/);
});
