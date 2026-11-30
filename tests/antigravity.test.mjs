import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, parseModels, parseReply, deniedActions } from '../server/antigravity.mjs';

test('Antigravity model list accepts model slugs and excludes CLI diagnostics', () => {
  assert.deepEqual(parseModels('Fetching available models...\ngemini-3.8-flash-low\tGemini Flash\nclaude-sonnet-4-6\tClaude\n'), ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
});
test('Antigravity prompts validate input and only include explicit editor context', () => {
  const body = { model: 'gemini-3.8-flash-low', messages: [{ role: 'user', content: 'Hello' }] };
  assert.ok(!buildPrompt(body).includes('"editor"'));
  assert.match(buildPrompt(body), /autonomous executor/);
  assert.match(buildPrompt({ ...body, agentTools: { definitions: [{ type: 'function', function: { name: 'execute_command', parameters: { type: 'object' } } }] } }), /execute_command/);
  assert.ok(buildPrompt({ ...body, context: { name: 'main.py', content: 'print(42)' } }).includes('print(42)'));
  assert.throws(() => buildPrompt({ ...body, model: '--dangerously-skip-permissions' }));
  assert.throws(() => buildPrompt({ ...body, messages: [{ role: 'system', content: 'x' }] }));
  assert.throws(() => buildPrompt({ ...body, context: { name: 'x', content: 'x'.repeat(128 * 1024 + 1) } }));
  assert.ok(deniedActions.includes('command(*)'));
  assert.ok(deniedActions.includes('read_file(*)'));
  assert.ok(deniedActions.includes('mcp(*)'));
});
test('Antigravity accepts successful text results and rejects tool activity and errors', () => {
  const success = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Ready' } });
  assert.deepEqual(parseReply(success), { content: 'Ready' });
  const requested = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify({ tool_call: { name: 'execute_command', arguments: { command: 'npm test' } } }) } });
  assert.deepEqual(parseReply(requested), { toolCall: { name: 'execute_command', arguments: { command: 'npm test' } } });
  assert.throws(() => parseReply(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool' } }) + '\n' + success), /tool action/);
  assert.throws(() => parseReply(JSON.stringify({ event: 'result', result: { status: 'ERROR' } })), /no successful reply/);
});
