import test from 'node:test';
import assert from 'node:assert/strict';
import { needsExecuteCommandRetry } from '../server/tool-intent.mjs';

const tools = { definitions: [{ type: 'function', function: { name: 'execute_command' } }] };

test('detects prose command approval requests without treating normal summaries as tool calls', () => {
  assert.equal(needsExecuteCommandRetry('Please approve the exact command:\n```bash\nnpm test\n```', tools), true);
  assert.equal(needsExecuteCommandRetry('Tests passed. Here is the configuration:\n```json\n{}\n```', tools), false);
  assert.equal(needsExecuteCommandRetry('Please approve:\n```bash\nnpm test\n```', { definitions: [] }), false);
});
