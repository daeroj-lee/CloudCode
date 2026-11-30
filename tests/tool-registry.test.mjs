import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../desktop/tool-registry.mjs';

const definition = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });

test('tool registry combines bundles and routes each tool to its executor', async () => {
  const calls = [];
  const bundle = new ToolRegistry()
    .register(definition('first_tool'), async args => { calls.push(['first', args]); return 1; })
    .addBundle({ definitions: [definition('second_tool')], prompt: 'Second prompt', has: name => name === 'second_tool', run: async (name, args) => { calls.push([name, args]); return 2; } })
    .bundle('Base prompt');
  assert.deepEqual(bundle.definitions.map(item => item.function.name), ['first_tool', 'second_tool']);
  assert.match(bundle.prompt, /Base prompt[\s\S]*Second prompt/);
  assert.equal(await bundle.run('first_tool', { a: 1 }), 1);
  assert.equal(await bundle.run('second_tool', { b: 2 }), 2);
  assert.deepEqual(calls, [['first', { a: 1 }], ['second_tool', { b: 2 }]]);
});

test('tool registry rejects duplicate names and unknown calls', async () => {
  const registry = new ToolRegistry().register(definition('same_tool'), async () => null);
  assert.throws(() => registry.register(definition('same_tool'), async () => null), /Duplicate agent tool/);
  await assert.rejects(Promise.resolve().then(() => registry.bundle().run('missing_tool', {})), /unavailable/);
});
