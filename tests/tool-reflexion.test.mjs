import test from 'node:test';
import assert from 'node:assert/strict';
import { compactToolResult, ReflexionState, truncateObservation } from '../server/tool-reflexion.mjs';

test('tool observations preserve short results and compact oversized output', () => {
  const short = { status: 'completed', output: 'ok' };
  assert.equal(compactToolResult(short), short);
  const compact = compactToolResult({ status: 'failed', output: 'x'.repeat(40000), exitCode: 1 });
  assert.equal(compact.status, 'failed');
  assert.equal(compact.exitCode, 1);
  assert.equal(compact.truncated, true);
  assert.match(compact.output, /CloudCode omitted/);
  assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') <= 16 * 1024);
  assert.ok(Buffer.byteLength(truncateObservation('é'.repeat(20000), 1024), 'utf8') <= 1024);
});

test('failed actions receive a Reflexion checkpoint and unchanged retries are identified', () => {
  const state = new ReflexionState();
  const first = state.observe('execute_command', { command: 'npm test' }, { status: 'failed', output: 'exit 1' });
  assert.equal(first.attempts, 1);
  assert.match(first.instruction, /diagnose the root cause/);
  const second = state.observe('execute_command', { command: 'npm test' }, { status: 'failed', output: 'exit 1' });
  assert.equal(second.attempts, 2);
  assert.match(second.instruction, /unchanged action has now failed 2 times/);
  const success = state.observe('execute_command', { command: 'npm test' }, { status: 'completed', output: 'passed' });
  assert.equal(success.instruction, '');
  assert.equal(state.observe('execute_command', { command: 'npm test' }, { status: 'failed', output: 'exit 1' }).attempts, 1);
});
