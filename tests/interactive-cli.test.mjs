import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { interactiveCliArguments, interactiveCliLaunchArguments } from '../server/interactive-cli.mjs';

test('interactive login commands run directly without packaged script files', () => {
  assert.deepEqual(interactiveCliArguments('codex', ['login']), ['-NoLogo', '-NoProfile', '-NoExit', '-Command', "& 'codex' 'login'"]);
  assert.deepEqual(interactiveCliArguments("C:\\Program Files\\Google's CLI\\agy.exe"),
    ['-NoLogo', '-NoProfile', '-NoExit', '-Command', "& 'C:\\Program Files\\Google''s CLI\\agy.exe'"]);
});

test('interactive login commands reject line breaks', () => {
  assert.throws(() => interactiveCliArguments('codex', ['login\nmalicious']), /Invalid/);
});

test('interactive login uses Start-Process with a separate visible PowerShell', () => {
  const cwd = path.resolve('runtime', 'codex');
  const launch = interactiveCliLaunchArguments('codex', ['login'], cwd);
  assert.deepEqual(launch.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(launch[3], /Start-Process/);
  assert.match(launch[3], /-NoExit/);
  assert.match(launch[3], /-WorkingDirectory/);
  assert.throws(() => interactiveCliLaunchArguments('codex', ['login'], 'relative'), /absolute/);
});
