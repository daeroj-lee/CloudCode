import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolveCli } from '../server/cli-resolver.mjs';
import { ProviderAuthManager } from '../desktop/provider-auth.mjs';
import { codexModels } from '../server/codex.mjs';

test('CLI lookup uses PATH and an explicit executable override', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-cli-'));
  try {
    const pathBin = path.join(root, 'path-bin');
    await mkdir(pathBin);
    const codex = path.join(pathBin, 'codex.exe');
    const agy = path.join(pathBin, 'agy.exe');
    await writeFile(codex, '');
    await writeFile(agy, '');
    assert.deepEqual(await resolveCli('codex', { PATH: pathBin }), { executable: codex, argsPrefix: [] });
    assert.deepEqual(await resolveCli('antigravity', { Path: pathBin }), { executable: agy, argsPrefix: [] });
    assert.deepEqual(await resolveCli('antigravity', { CLOUDCODE_ANTIGRAVITY_PATH: agy }), { executable: agy, argsPrefix: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex npm command shim resolves to its Node entry point without a shell', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-codex-shim-'));
  try {
    const script = path.join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const shim = path.join(root, 'codex.cmd');
    const node = path.join(root, 'node.exe');
    await mkdir(path.dirname(script), { recursive: true });
    await Promise.all([writeFile(script, ''), writeFile(shim, ''), writeFile(node, '')]);
    assert.deepEqual(await resolveCli('codex', { PATH: root }), { executable: node, argsPrefix: [script] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Missing CLI is reported to the sign-in UI as an actionable state', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-cli-missing-'));
  try {
    const manager = new ProviderAuthManager({ PATH: root, LOCALAPPDATA: root });
    const state = await manager.start('antigravity');
    assert.equal(state.status, 'error');
    assert.equal(state.errorCode, 'CLI_NOT_FOUND');
    assert.equal(state.code, '');
    assert.match(state.message, /official CLI docs/);
    assert.match(state.setupUrl, /^https:\/\/antigravity\.google\//);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex app-server startup failure includes the process error output', { skip: process.platform !== 'win32' }, async () => {
  const previous = process.env.CLOUDCODE_CODEX_PATH;
  process.env.CLOUDCODE_CODEX_PATH = process.execPath;
  try {
    await assert.rejects(codexModels(), /Codex app server ended before responding\.[\s\S]*Cannot find module/);
  } finally {
    if (previous === undefined) delete process.env.CLOUDCODE_CODEX_PATH;
    else process.env.CLOUDCODE_CODEX_PATH = previous;
  }
});
