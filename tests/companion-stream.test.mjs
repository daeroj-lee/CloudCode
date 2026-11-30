import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.location = { hash: '#token=fixture', pathname: '/', search: '' };
globalThis.history = { replaceState: () => {} };
const { companionStream } = await import('../src/companion.js');

test('a truncated response cannot be reported as a completed reply', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ type: 'content', text: 'Partial answer' }) + '\n'));
  await assert.rejects(companionStream('ollama/chat/stream', {}, undefined), /ended before completion/);
});

test('a completed stream returns its final content and usage', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response([
    JSON.stringify({ type: 'content', text: 'Verified answer' }),
    JSON.stringify({ type: 'done', usage: { totalTokens: 12 } })
  ].join('\n')));
  const result = await companionStream('ollama/chat/stream', {}, undefined);
  assert.deepEqual(result, { content: 'Verified answer', usage: { totalTokens: 12 } });
});
