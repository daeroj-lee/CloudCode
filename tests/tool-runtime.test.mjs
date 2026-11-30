import test from 'node:test';
import assert from 'node:assert/strict';
import { cancellableToolBundle, mergeToolBundles } from '../server/tool-runtime.mjs';

const definition = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });
const bundle = (name, value) => ({ definitions: [definition(name)], prompt: `${name} prompt`, has: candidate => candidate === name, run: async () => value });

test('shared tool runtime merges provider tools and keeps first owner on collisions', async () => {
  const tools = mergeToolBundles(bundle('execute_command', 'native'), bundle('search_memory', 'memory'), bundle('execute_command', 'duplicate'));
  assert.deepEqual(tools.definitions.map(item => item.function.name), ['execute_command', 'search_memory']);
  assert.equal(await tools.run('execute_command', {}), 'native');
  assert.equal(await tools.run('search_memory', {}), 'memory');
  assert.match(tools.prompt, /execute_command prompt[\s\S]*search_memory prompt/);
});

test('cancelled chat cannot start another tool or consume a late tool result', async () => {
  const controller = new AbortController();
  let calls = 0;
  const tools = cancellableToolBundle({ run: async () => { calls++; controller.abort(); return 'late result'; } }, controller.signal);
  await assert.rejects(tools.run('first', {}), { name: 'AbortError' });
  await assert.rejects(tools.run('second', {}), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('cancellable tool runtime passes the request signal through merged bundles', async () => {
  const controller = new AbortController();
  let received;
  const merged = mergeToolBundles({ definitions: [definition('read_url')], has: name => name === 'read_url',
    run: async (_name, _args, options) => { received = options.signal; return 'page'; } });
  const tools = cancellableToolBundle(merged, controller.signal);
  assert.equal(await tools.run('read_url', { url: 'https://example.com' }), 'page');
  assert.equal(received, controller.signal);
});
