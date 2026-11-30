import test from 'node:test';
import assert from 'node:assert/strict';
import { listAgents, readAgent } from '../server/agents.mjs';

test('bundles the autonomous engineer profile with an observable verification loop', async () => {
  const agents = await listAgents();
  assert.ok(agents.includes('agency-autonomous-engineer'));

  const instructions = await readAgent('agency-autonomous-engineer');
  assert.match(instructions, /one bounded action at a time/i);
  assert.match(instructions, /run the smallest meaningful test/i);
  assert.match(instructions, /Do not reveal private hidden reasoning/i);
});

test('bundles a general profile for normal questions and daily tasks', async () => {
  const agents = await listAgents();
  assert.ok(agents.includes('agency-general-assistant'));
  const instructions = await readAgent('agency-general-assistant');
  assert.match(instructions, /Answer ordinary questions directly/i);
  assert.match(instructions, /tools only when they are actually needed/i);
  assert.match(instructions, /Do not expose private hidden reasoning/i);
});
