import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

function findPython() {
  if (process.env.CLOUDCODE_TEST_PYTHON) return process.env.CLOUDCODE_TEST_PYTHON;
  if (process.platform !== 'win32') return 'python3';
  const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python/pythoncore-3.14-64/python.exe') : '';
  return local && existsSync(local) ? local : 'python.exe';
}

test('native MCP offline import preserves IDs, originals, repeated imports and rollback', () => {
  const python = findPython();
  const result = spawnSync(python, ['build/test_native_mcp_import.py'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' }, timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});
