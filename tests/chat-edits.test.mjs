import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFileReplacement } from '../src/chat-edits.js';

test('extracts the final complete fenced file for editor review', () => {
  assert.equal(extractFileReplacement('Use this:\n```js\nconst value = 1;\n```'), 'const value = 1;\n');
  assert.equal(extractFileReplacement('```txt\nold\n```\n```txt\nnew\n```'), 'new\n');
  assert.equal(extractFileReplacement('No complete file here.'), null);
});
