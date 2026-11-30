import test from 'node:test';
import assert from 'node:assert/strict';
import { revisedConversation } from '../src/chat-revision.js';
import { ForgeService } from '../desktop/forge-service.mjs';

test('editing a user message retains earlier context and attachments and removes only later conversation', () => {
  const attachment = { id: 'image-reference' };
  const original = [{ role: 'user', content: 'First' }, { role: 'assistant', content: 'Answer' }, { role: 'user', content: 'Old', attachments: [attachment] }, { role: 'assistant', content: 'Later' }];
  const revised = revisedConversation(original, 2, ' Updated direction ');
  assert.equal(revised.length, 3);
  assert.equal(revised[2].content, 'Updated direction');
  assert.deepEqual(revised[2].attachments, [attachment]);
  assert.equal(original[2].content, 'Old');
  assert.equal(original.length, 4);
  assert.throws(() => revisedConversation(original, 1, 'test'), /user message/);
  assert.throws(() => revisedConversation(original, 2, '  '), /Enter a message/);
});

test('company SSO errors identify the selected profile without using another credential', async () => {
  const used = [];
  const service = new ForgeService({ getToken: async (...args) => { used.push(args); return 'private-fixture-token'; },
    fetchImpl: async () => new Response(JSON.stringify({ message: 'Resource protected by SAML enforcement' }), { status: 403, headers: { 'x-github-sso': 'required; url=https://github.com/orgs/example/sso' } }) });
  await assert.rejects(service.repositories({ provider: 'github', host: 'github.com', profile: 'Work' }), /Company SSO authorization is required for the Work profile/);
  assert.deepEqual(used, [['github', 'github.com', 'Work']]);
});
