import test from 'node:test';
import assert from 'node:assert/strict';
import { insertTerminalPaste, normalizeTerminalDraft, terminalSubmission } from '../src/terminal-input.js';

test('multiline terminal paste preserves separate editable lines', () => {
  const inserted = insertTerminalPaste('before ', 'first\r\nsecond\nthird', 7, 7);
  assert.deepEqual(inserted, { value: 'before first\nsecond\nthird', cursor: 25, lines: 3 });
  assert.equal(normalizeTerminalDraft('one\rtwo\r\nthree'), 'one\ntwo\nthree');
});

test('terminal submission sends every pasted line with its own Enter', () => {
  const submission = terminalSubmission('Get-Location\nGet-ChildItem\n', false);
  assert.equal(submission.payload, 'Get-Location\rGet-ChildItem\r');
  assert.deepEqual(submission.history, ['Get-ChildItem', 'Get-Location']);
});

test('password submission stays single-line and is never saved to history', () => {
  assert.deepEqual(terminalSubmission('secret\nignored', true), { payload: 'secret\r', history: [] });
});
