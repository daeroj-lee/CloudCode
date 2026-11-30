import test from 'node:test';
import assert from 'node:assert/strict';
import { IncrementalToolCallParser } from '../server/incremental-tool-call.mjs';

test('incremental parser detects a tool call split across stream chunks', () => {
  const parser = new IncrementalToolCallParser();
  assert.deepEqual(parser.push('Checking first. {"tool_'), { content: 'Checking first. ' });
  assert.deepEqual(parser.push('call":{"name":"read_file","arguments":{"path":"src/a.ts"'), { content: '' });
  assert.deepEqual(parser.push('}}} trailing'), { content: '', toolCall: { name: 'read_file', arguments: { path: 'src/a.ts' } } });
  assert.deepEqual(parser.finish(), { content: ' trailing' });
});

test('incremental parser preserves ordinary JSON and braces in strings', () => {
  const parser = new IncrementalToolCallParser();
  const first = parser.push('Result {"value":"}"} complete');
  const final = parser.finish();
  assert.equal(first.content + final.content, 'Result {"value":"}"} complete');
});
