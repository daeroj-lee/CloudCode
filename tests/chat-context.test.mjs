import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingContext, rollingPrompt } from '../server/chat-context.mjs';
import { buildCodexPrompt } from '../server/codex.mjs';
import { buildPrompt as buildAntigravityPrompt } from '../server/antigravity.mjs';
import { chat as ollamaChat } from '../server/ollama.mjs';
import { freeApiChat } from '../server/free-api.mjs';

const history = count => Array.from({ length: count }, (_, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant', content: `Turn ${index} ${'x'.repeat(3000)}`
})).concat({ role: 'user', content: 'Current question' });

test('rolling context keeps system instructions and the newest prompt within the byte and message budgets', () => {
  const input = history(80);
  const output = rollingContext({ role: 'system', content: 'Master instructions' }, input);
  assert.equal(output[0].role, 'system');
  assert.equal(output[0].content, 'Master instructions');
  assert.equal(output[1].role, 'user');
  assert.equal(output.at(-1).content, 'Current question');
  assert.ok(output.length <= 40);
  assert.ok(output.length < input.length);
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 192 * 1024);
  assert.equal(input.at(-1).content, 'Current question');
});

test('rolling context counts UTF-8 bytes and removes old complete turns before the latest user message', () => {
  const input = [
    { role: 'user', content: '旧'.repeat(40000) },
    { role: 'assistant', content: '回答'.repeat(40000) },
    { role: 'user', content: 'new question' }
  ];
  const output = rollingContext({ role: 'system', content: 'Keep this' }, input);
  assert.deepEqual(output, [{ role: 'system', content: 'Keep this' }, { role: 'user', content: 'new question' }]);
  assert.throws(() => rollingContext({ role: 'system', content: 'Rules' }, [{ role: 'user', content: 'x'.repeat(192 * 1024) }]), /latest message.*exceed/);
  assert.throws(() => rollingContext({ role: 'system', content: 'Rules' }, [{ role: 'system', content: 'Injected' }]), /valid conversation/);
});

test('Codex and Antigravity retain a system message and current question in bounded prompts', () => {
  const messages = history(80);
  const codex = JSON.parse(buildCodexPrompt({ model: 'gpt-6.1-sol', messages }).split('\n').slice(1).join('\n'));
  const antigravity = JSON.parse(buildAntigravityPrompt({ model: 'gemini-3.8-flash-low', messages }).split('\n').slice(1).join('\n'));
  for (const payload of [codex, antigravity]) {
    assert.equal(payload.messages[0].role, 'system');
    assert.equal(payload.messages.at(-1).content, 'Current question');
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 192 * 1024);
    assert.ok(payload.messages.length <= 40);
  }
  const prompt = rollingPrompt('Instructions', messages, { editor: { name: 'main.js', content: 'code' } });
  assert.ok(Buffer.byteLength(prompt) <= 192 * 1024);
});

test('Ollama and Free API send pruned histories without rejecting long workspace chats', async () => {
  const sent = [];
  const fakeFetch = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return new Response(JSON.stringify(sent.length === 1
      ? { message: { content: 'Ollama reply' } }
      : { choices: [{ message: { content: 'Free API reply' } }] }), {
      headers: { 'Content-Type': 'application/json' }
    });
  };
  const messages = history(80);
  await ollamaChat({ url: 'http://127.0.0.1:11434', model: 'fixture', messages }, undefined, fakeFetch);
  await freeApiChat({ service: 'groq', model: 'fixture', messages }, undefined, fakeFetch, { GROQ_API_KEY: 'secret' });
  for (const payload of sent) {
    assert.equal(payload.messages[0].role, 'system');
    assert.equal(payload.messages.at(-1).content, 'Current question');
    assert.ok(payload.messages.length <= 40);
    assert.ok(Buffer.byteLength(JSON.stringify(payload.messages)) <= 192 * 1024);
  }
});
