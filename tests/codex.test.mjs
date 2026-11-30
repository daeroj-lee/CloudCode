import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexPrompt, parseCodexReply } from '../server/codex.mjs';

test('Codex prompts validate input and only include explicit editor context', () => {
  const body = { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'Hello' }] };
  assert.ok(!buildCodexPrompt(body).includes('"editor"'));
  assert.match(buildCodexPrompt(body), /autonomous executor/);
  assert.match(buildCodexPrompt({ ...body, agentTools: { definitions: [{ type: 'function', function: { name: 'execute_command', parameters: { type: 'object' } } }] } }), /execute_command/);
  assert.ok(buildCodexPrompt({ ...body, context: { name: 'main.py', content: 'print(42)' } }).includes('print(42)'));
  assert.throws(() => buildCodexPrompt({ ...body, model: '--dangerously-bypass-approvals-and-sandbox' }));
  assert.throws(() => buildCodexPrompt({ ...body, messages: [{ role: 'system', content: 'x' }] }));
  assert.throws(() => buildCodexPrompt({ ...body, context: { name: 'x', content: 'x'.repeat(128 * 1024 + 1) } }));
});

test('Codex parser accepts structured text and rejects tool activity', () => {
  const reply = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ content: 'Ready' }) } });
  assert.deepEqual(parseCodexReply(reply), { content: 'Ready' });
  const requested = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ tool_call: { name: 'execute_command', arguments: { command: 'npm test' } } }) } });
  assert.deepEqual(parseCodexReply(requested), { toolCall: { name: 'execute_command', arguments: { command: 'npm test' } } });
  const tool = JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'whoami' } });
  assert.throws(() => parseCodexReply(tool + '\n' + reply), /tool action/);
  assert.throws(() => parseCodexReply(JSON.stringify({ type: 'turn.completed' })), /no text reply/);
});
