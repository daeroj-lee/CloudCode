import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionHarness } from '../server/execution-harness.mjs';

test('steering preserves executing tool results and discards unexecuted calls', async () => {
  let harness, rounds = 0; const executed = [];
  harness = new ExecutionHarness({
    adapter: { generate: async messages => {
      if (++rounds === 1) return { content: '', toolCalls: [{ name: 'first', arguments: {} }, { name: 'obsolete', arguments: {} }] };
      assert.ok(messages.some(message => message.content === 'Change direction'));
      assert.ok(messages.some(message => message.content.includes('completed-first')));
      return { content: 'Done' };
    } },
    tools: { has: () => true, run: async name => { executed.push(name); harness.steer('Change direction'); return { output: 'completed-first' }; } }
  });
  assert.equal((await harness.run([{ role: 'user', content: 'Start' }])).content, 'Done');
  assert.deepEqual(executed, ['first']);
  assert.equal(harness.state, 'completed');
});

test('steering interrupts generation and rejects a late stale response', async () => {
  let started; const ready = new Promise(resolve => { started = resolve; }); let rounds = 0;
  const harness = new ExecutionHarness({ adapter: { generate: async (_messages, { signal }) => {
    if (++rounds > 1) return { content: 'New direction' };
    started();
    return new Promise(resolve => signal.addEventListener('abort', () => resolve({ content: 'Stale answer' }), { once: true }));
  } } });
  const task = harness.run([{ role: 'user', content: 'Start' }]);
  await ready; harness.steer('Correction');
  const result = await task;
  assert.equal(result.content, 'New direction');
  assert.equal(result.messages.some(message => message.content === 'Stale answer'), false);
  assert.throws(() => harness.steer('Late correction'), /no longer/);
});
