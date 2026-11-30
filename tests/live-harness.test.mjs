import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveHarness } from '../server/live-harness.mjs';

test('live provider steering waits for the running tool and preserves its observation', async () => {
  let task, calls = 0; const events = [], executed = [];
  const controller = new AbortController();
  task = createLiveHarness({ messages: [{ role: 'user', content: 'Original' }], agentTools: {
    definitions: [], has: () => true,
    run: async name => { executed.push(name); task.harness.steer('New direction'); return { output: 'completed command' }; }
  } }, controller, async (body, signal) => {
    if (++calls === 1) { await body.agentTools.run('execute_command', {}); throw new Error('Obsolete generation continued'); }
    assert.ok(body.messages.some(message => message.content.includes('completed command')));
    assert.ok(body.messages.some(message => message.content === 'New direction'));
    signal.throwIfAborted(); return { content: 'Updated result' };
  }, event => events.push(event));
  assert.equal((await task.run()).content, 'Updated result');
  assert.deepEqual(executed, ['execute_command']);
  assert.ok(events.some(event => event.type === 'harness_checkpoint'));
});

test('live provider Stop cancels execution without accepting a late result', async () => {
  const controller = new AbortController();
  const task = createLiveHarness({ messages: [{ role: 'user', content: 'Original' }] }, controller, async () => {
    controller.abort(); return { content: 'Late result' };
  });
  await assert.rejects(task.run(), { name: 'AbortError' });
  assert.equal(task.harness.state, 'cancelled');
});
