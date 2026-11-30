import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
test('native MCP offline import preserves IDs, originals, repeated imports and rollback', () => {
  const python = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Python/pythoncore-3.14-64/python.exe') : 'python3';
  const result = spawnSync(python, ['build/test_native_mcp_import.py'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' }, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
});
