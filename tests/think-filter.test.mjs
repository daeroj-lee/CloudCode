import test from 'node:test';
import assert from 'node:assert/strict';
import { ThinkTagFilter } from '../server/think-filter.mjs';

test('think tag filter handles tags split across stream chunks', () => {
  const filter = new ThinkTagFilter();
  const output = ['Before <th', 'ink>private chain', '</thi', 'nk>After'].map(value => filter.push(value));
  assert.equal(output.map(item => item.content).join('') + filter.finish().content, 'Before After');
  assert.equal(output.map(item => item.reasoning).join(''), 'private chain');
  assert.equal(output.some(item => item.enteredThinking), true);
  assert.equal(output.some(item => item.exitedThinking), true);
});

test('think tag filter returns an unclosed reasoning block without mixing it into the answer', () => {
  const filter = new ThinkTagFilter();
  assert.equal(filter.push('<think>private').content, '');
  assert.deepEqual(filter.finish(), { content: '', reasoning: '', wasThinking: true });
});
