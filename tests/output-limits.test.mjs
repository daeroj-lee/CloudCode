import test from 'node:test';
import assert from 'node:assert/strict';
import { CappedCommandOutput } from '../desktop/output-limits.mjs';

test('command output keeps the complete result below the limit', () => {
  const output = new CappedCommandOutput(100);
  output.append('alpha');
  output.append(' beta');
  assert.equal(output.value(), 'alpha beta');
  assert.equal(output.truncated, false);
});

test('command output preserves its beginning and end while dropping the middle', () => {
  const output = new CappedCommandOutput(100);
  output.append('H'.repeat(80));
  output.append('M'.repeat(80));
  output.append('T'.repeat(80));
  const value = output.value();
  assert.equal(output.truncated, true);
  assert.equal(output.totalChars, 240);
  assert.match(value, /^H{50}/);
  assert.match(value, /240 characters total/);
  assert.match(value, /T{50}$/);
  assert.ok(value.length < 250);
});
