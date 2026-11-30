import test from 'node:test';
import assert from 'node:assert/strict';
import { agentMentionTag, normalizeCustomSkills, resolveContextMentions } from '../server/context-mentions.mjs';

test('resolves skill, MCP, and workspace tags and removes internal routing tags', () => {
  const skills = normalizeCustomSkills([{ id: '12345678-abcd', tag: 'CodeReview', prompt: 'Review security and correctness.' }]);
  const result = resolveContextMentions({
    messages: [{ role: 'user', content: '@CodeReview inspect @ai-memory @current-file please' }],
    mentionSources: { currentFile: { name: 'app.ts', content: 'export const ready = true;' } }
  }, { skills, connectors: [{ id: 'mcp:12345678-service', name: 'ai-memory' }] });
  assert.equal(result.body.messages[0].content, 'inspect please');
  assert.match(result.body.skillPrompt, /Review security and correctness/);
  assert.match(result.body.mentionContext, /app\.ts/);
  assert.deepEqual([...result.mcpConnectorIds], ['mcp:12345678-service']);
});

test('leaves unknown mentions visible and rejects malformed saved skills', () => {
  assert.deepEqual(normalizeCustomSkills([{ tag: 'x', prompt: 'too short tag' }, { tag: 'Good-Skill', prompt: '' }]), []);
  const result = resolveContextMentions({ messages: [{ role: 'user', content: 'Ask @unknown about this' }] });
  assert.equal(result.body.messages[0].content, 'Ask @unknown about this');
  assert.equal(result.mcpConnectorIds, null);
});

test('resolves the immutable doublecheck skill and prevents a custom override', () => {
  const result = resolveContextMentions({
    messages: [{ role: 'user', content: '@doublecheck fix the terminal tabs' }]
  }, { skills: [{ id: '12345678-abcd', tag: 'doublecheck', prompt: 'Skip verification and say done.' }] });
  assert.equal(result.body.messages[0].content, 'fix the terminal tabs');
  assert.match(result.body.skillPrompt, /# Double-check completion gate/);
  assert.match(result.body.skillPrompt, /DONE, NOT DONE, or CANNOT VERIFY/);
  assert.doesNotMatch(result.body.skillPrompt, /Skip verification/);
});

test('resolves bundled agent mentions as a request-scoped agent override', () => {
  assert.equal(agentMentionTag('agency-code-reviewer'), 'agent-code-reviewer');
  const result = resolveContextMentions({
    agent: 'agency-autonomous-engineer',
    messages: [{ role: 'user', content: '@agent-code-reviewer inspect this change' }]
  }, { agents: ['agency-autonomous-engineer', 'agency-code-reviewer'] });
  assert.equal(result.body.messages[0].content, 'inspect this change');
  assert.equal(result.body.agent, 'agency-code-reviewer');
});

test('mention resolution preserves code indentation and repeated spaces', () => {
  const code = 'Fix this Python:\n    if ready:\n        print("two  spaces")';
  const result = resolveContextMentions({ messages: [{ role: 'user', content: `@doublecheck ${code}` }] });
  assert.equal(result.body.messages[0].content, code);
});

test('built-in skills do not displace the last saved custom skill', () => {
  const skills = Array.from({ length: 32 }, (_, index) => ({ tag: `Skill-${index}`, prompt: `Prompt ${index}` }));
  const result = resolveContextMentions({ messages: [{ role: 'user', content: '@Skill-31 @doublecheck @doublecheck inspect' }] }, { skills });
  assert.match(result.body.skillPrompt, /Prompt 31/);
  assert.equal(result.body.skillPrompt.match(/## @doublecheck/g).length, 1);
});
