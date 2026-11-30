import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveEntryIsSafe, ForgeService, forgeHost } from '../desktop/forge-service.mjs';

const response = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

test('named connections select their own credential and do not fall back when missing', async () => {
  const used = [];
  const service = new ForgeService({
    getToken: async (_provider, _host, profile) => ({ Personal: 'personal-secret', Work: 'company-secret' })[profile] || '',
    approve: async () => true,
    fetchImpl: async (_url, options) => { used.push(options.headers.Authorization); return response(200, { login: 'account' }); }
  });
  await service.status({ provider: 'github', host: 'github.com', profile: 'Personal' });
  await service.status({ provider: 'github', host: 'github.com', profile: 'Work' });
  await assert.rejects(service.status({ provider: 'github', host: 'github.com', profile: 'Missing' }), /Sign in/);
  assert.deepEqual(used, ['Bearer personal-secret', 'Bearer company-secret']);
});

test('managed runtime archives reject traversal and absolute paths', () => {
  assert.equal(archiveEntryIsSafe('gh/bin/gh.exe'), true);
  assert.equal(archiveEntryIsSafe('../gh.exe'), false);
  assert.equal(archiveEntryIsSafe('folder/../../gh.exe'), false);
  assert.equal(archiveEntryIsSafe('C:\\Windows\\gh.exe'), false);
  assert.equal(archiveEntryIsSafe('/tmp/gh'), false);
});

test('forge service isolates hostnames and never returns its token', async () => {
  const requests = [];
  const service = new ForgeService({
    getToken: async () => 'secret-token', approve: async () => true,
    fetchImpl: async (url, options) => { requests.push({ url, options }); return response(200, { login: 'octocat' }); }
  });
  const status = await service.status({ provider: 'github', host: 'github.com' });
  assert.equal(status.account, 'octocat');
  assert.equal(JSON.stringify(status).includes('secret-token'), false);
  assert.equal(requests[0].url, 'https://api.github.com/user');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer secret-token');
  assert.throws(() => forgeHost('https://github.com', 'github.com'), /valid Git host/);
});

test('forge mutations always require approval and preserve rejection', async () => {
  let fetched = false;
  const service = new ForgeService({ getToken: async () => 'token', approve: async () => false, fetchImpl: async () => { fetched = true; return response(200, {}); } });
  const result = await service.mutate(9, { provider: 'github', host: 'github.com' }, 'comment', { repository: 'acme/demo', number: 7, body: 'reviewed' });
  assert.deepEqual(result, { status: 'rejected' });
  assert.equal(fetched, false);
});

test('GitHub and GitLab issue payloads normalize to one model', async () => {
  const payloads = {
    github: [{ id: 1, number: 2, title: 'GitHub issue', body: 'body', state: 'open', user: { login: 'alice' }, assignees: [{ login: 'bob' }], labels: [{ name: 'bug' }], updated_at: 'now' }],
    gitlab: [{ id: 3, iid: 4, title: 'GitLab issue', description: 'body', state: 'opened', author: { username: 'carol' }, assignees: [{ username: 'dan' }], labels: ['feature'], updated_at: 'later' }]
  };
  for (const provider of ['github', 'gitlab']) {
    const service = new ForgeService({ getToken: async () => 'token', approve: async () => true, fetchImpl: async () => response(200, payloads[provider]) });
    const [issue] = await service.issues({ provider, host: provider === 'github' ? 'github.com' : 'gitlab.com' }, 'acme/demo');
    assert.equal(issue.number, provider === 'github' ? 2 : 4);
    assert.equal(issue.labels.length, 1);
    assert.equal(issue.assignees.length, 1);
  }
});


test('pull and merge requests normalize details with profile-scoped reads', async () => {
  for (const provider of ['github', 'gitlab']) {
    const calls = [];
    const item = { id: 8, number: 8, iid: 8, title: 'Review fix', body: 'Description', description: 'Description', state: 'open', draft: true, head: { ref: 'fix' }, base: { ref: 'main' }, source_branch: 'fix', target_branch: 'main', user: { login: 'author' }, author: { username: 'author' } };
    const service = new ForgeService({ getToken: async (_p, _h, profile) => { assert.equal(profile, 'Work'); return 'token'; }, approve: async () => true, fetchImpl: async url => { calls.push(url); return response(200, url.includes('/comments') || url.includes('/notes') ? [] : url.includes('per_page=30') ? [item] : item); } });
    const connection = { provider, host: provider === 'github' ? 'github.com' : 'gitlab.com', profile: 'Work' };
    const result = await service.changeRequests(connection, 'acme/demo');
    assert.equal(result.requests[0].sourceBranch, 'fix');
    assert.equal(result.requests[0].draft, true);
    assert.equal(result.nextPage, null);
    const detail = await service.changeRequest(connection, 'acme/demo', 8);
    assert.equal(detail.number, 8);
    assert.deepEqual(detail.comments, []);
    assert.ok(calls.length === 3);
    await assert.rejects(service.changeRequests(connection, 'acme/demo', { page: 0 }));
  }
});

test('draft request creation accepts multiline description and remains approval gated', async () => {
  let approved = false; const bodies = [];
  const service = new ForgeService({ getToken: async () => 'token', approve: async () => approved, fetchImpl: async (_url, options) => { bodies.push(JSON.parse(options.body)); return response(200, { number: 9 }); } });
  const connection = { provider: 'github', host: 'github.com' };
  const data = { repository: 'acme/demo', title: 'Fix', body: 'Summary\nTests passed', sourceBranch: 'fix', targetBranch: 'main' };
  assert.equal((await service.mutate(1, connection, 'change-request', data)).status, 'rejected');
  assert.equal(bodies.length, 0);
  approved = true;
  await service.mutate(1, connection, 'change-request', data);
  assert.equal(bodies[0].draft, true);
  assert.equal(bodies[0].body, data.body);
  await assert.rejects(service.mutate(1, connection, 'change-request', { ...data, targetBranch: 'fix' }));
});


test('GitHub and GitLab create draft and ready requests only after approval', async () => {
  for (const provider of ['github', 'gitlab']) {
    const sent = [], approvals = [];
    const service = new ForgeService({ getToken: async () => 'fixture-token', approve: async (_window, preview) => { approvals.push(preview); return true; }, fetchImpl: async (url, options) => { sent.push({ url, body: JSON.parse(options.body) }); return response(200, { number: 11, iid: 11 }); } });
    const connection = { provider, host: `${provider}.com`, profile: 'Work' };
    for (const draft of [true, false]) await service.mutate(1, connection, 'change-request', { repository: 'acme/demo', title: 'Fix issue', body: 'Verified tests', sourceBranch: 'fix', targetBranch: 'main', draft });
    assert.equal(approvals.length, 2);
    assert.ok(approvals.every(item => item.action === 'forge_mutation' && item.summary.includes('Work')));
    if (provider === 'github') assert.deepEqual(sent.map(item => item.body.draft), [true, false]);
    else assert.deepEqual(sent.map(item => item.body.title), ['Draft: Fix issue', 'Fix issue']);
  }
});
