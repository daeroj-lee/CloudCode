import test from 'node:test';
import assert from 'node:assert/strict';
import { activeAtMention, applyAtMention } from '../src/at-mentions.js';

test('finds an active mention at the cursor and replaces only that token', () => {
  const value = 'Please use @ai to check';
  const mention = activeAtMention(value, 14);
  assert.deepEqual(mention, { start: 11, end: 14, query: 'ai' });
  assert.deepEqual(applyAtMention(value, mention, 'ai-memory'), { value: 'Please use @ai-memory to check', cursor: 22 });
});

test('does not open mention completion in the middle of a word', () => {
  assert.equal(activeAtMention('email@example', 13), null);
});
