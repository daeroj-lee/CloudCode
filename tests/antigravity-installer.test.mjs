import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { antigravityInstallerUrl, installAntigravityCli } from '../desktop/antigravity-installer.mjs';

test('downloads the official Antigravity installer and verifies the installed CLI', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-agy-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'local', 'agy', 'bin', 'agy.exe');
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, 'fixture');
  let requested = '';
  let spawned = null;
  const fetchImpl = async url => {
    requested = url;
    return new Response('Write-Output "Installing Antigravity agy"', { status: 200, headers: { 'content-length': '45' } });
  };
  const spawnImpl = (command, args, options) => {
    spawned = { command, args, options };
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  const result = await installAntigravityCli({ env: { SystemRoot: 'C:\\Windows', LOCALAPPDATA: path.join(root, 'local'), PATH: '' }, fetchImpl, spawnImpl, temporaryRoot: root });
  assert.equal(requested, antigravityInstallerUrl);
  assert.equal(result.executable, executable);
  assert.match(spawned.command, /powershell\.exe$/i);
  assert.ok(spawned.args.includes('-NonInteractive'));
  assert.equal(spawned.options.windowsHide, true);
});

