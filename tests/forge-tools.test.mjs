import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionFromBinding, mergeRepositoryBinding, normalizeForgeConnection } from '../server/forge-connection.mjs';
import { ForgeToolService } from '../desktop/forge-tools.mjs';
import { ForgeService } from '../desktop/forge-service.mjs';

const binding = (profile, provider = 'github', hostname = 'github.com') => ({ provider, hostname, profile, repository: 'company/project', remote: `https://${hostname}/company/project.git` });
const response = data => ({ ok: true, status: 200, json: async () => data });

test('connection validation preserves explicit enterprise providers and rejects malformed profiles', () => {
  assert.deepEqual(connectionFromBinding(binding('Work', 'gitlab', 'code.company.test')), { provider: 'gitlab', host: 'code.company.test', profile: 'Work' });
  assert.equal(connectionFromBinding({ hostname: 'gitlab-looking.company.test', repository: 'team/project' }), null);
  assert.deepEqual(connectionFromBinding({ hostname: 'github.com', repository: 'team/project' }), { provider: 'github', host: 'github.com', profile: 'Default' });
  for (const profile of ['', null, '../Personal', 'Personal\n', 42]) assert.throws(() => connectionFromBinding(binding(profile)), /profile name/);
  assert.throws(() => normalizeForgeConnection({ provider: 'other', host: 'github.com' }), /Choose GitHub/);
  assert.throws(() => normalizeForgeConnection({ provider: 'gitlab', host: 'github.com' }), /does not match/);
  assert.throws(() => normalizeForgeConnection({ provider: 'github', host: 'https://github.com' }), /host name/);
  assert.throws(() => connectionFromBinding({ ...binding('Personal'), repository: '../project' }), /Invalid repository/);
});

test('repository refresh preserves its selected provider and profile without mutating saved input', () => {
  const previous = binding('Work', 'gitlab', 'code.company.test');
  const discovered = { hostname: previous.hostname, repository: previous.repository, remote: previous.remote, branch: 'main' };
  const merged = mergeRepositoryBinding(previous, discovered);
  assert.equal(merged.profile, 'Work');
  assert.equal(merged.provider, 'gitlab');
  assert.equal(discovered.profile, undefined);
  assert.equal(mergeRepositoryBinding(undefined, { hostname: 'github.com', repository: 'team/demo', remote: 'https://github.com/team/demo.git' }).profile, 'Default');
});

test('all agent forge operations carry the bound profile and cannot substitute an argument credential', async () => {
  const lookups = [], requests = [], approvals = [];
  const forge = new ForgeService({
    getToken: async (provider, host, profile) => { lookups.push({ provider, host, profile }); return `${profile}-credential`; },
    approve: async (_windowId, request) => { approvals.push(request); return true; },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url.endsWith('/comments?per_page=100')) return response([]);
      if (url.includes('/issues?')) return response([]);
      return response({ number: 3, title: 'Task', state: 'open' });
    }
  });
  for (const profile of ['Personal', 'Work']) {
    const tools = new ForgeToolService({ forgeService: forge, getBinding: () => binding(profile) }).toolBundle(1, 'workspace');
    await tools.run('repo_list_issues');
    await tools.run('repo_get_issue', { number: 3 });
    await tools.run('repo_create_issue', { title: 'Task', repository: 'other/target', profile: 'Default' });
    await tools.run('repo_update_issue', { number: 3, state: 'closed' });
    await tools.run('repo_comment_issue', { number: 3, body: 'Reviewed' });
    await tools.run('repo_create_change_request', { title: 'Fix', sourceBranch: 'cloudcode/issue-3', targetBranch: 'main' });
  }
  assert.equal(lookups.length, 14);
  assert.ok(lookups.slice(0, 7).every(value => value.profile === 'Personal'));
  assert.ok(lookups.slice(7).every(value => value.profile === 'Work'));
  assert.ok(requests.every(value => value.url.startsWith('https://api.github.com/repos/company/project/')));
  assert.equal(requests[0].options.headers.Authorization, 'Bearer Personal-credential');
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer Work-credential');
  assert.equal(approvals.length, 8);
  assert.ok(approvals.slice(4).every(value => value.summary.includes('profile Work')));
  assert.ok(!JSON.stringify(approvals).includes('-credential'));
});

test('agent forge calls with a missing named profile never use the Default account', async () => {
  const lookups = [];
  const forge = new ForgeService({
    getToken: async (_provider, _host, profile) => { lookups.push(profile); return profile === 'Default' ? 'default-secret' : ''; },
    approve: async () => true,
    fetchImpl: async () => assert.fail('Missing profile must not make a request')
  });
  const tools = new ForgeToolService({ forgeService: forge, getBinding: () => binding('Work') }).toolBundle(1, 'workspace');
  await assert.rejects(tools.run('repo_list_issues'), /Work profile/);
  await assert.rejects(tools.run('repo_comment_issue', { number: 3, body: 'Comment' }), /Work profile/);
  assert.deepEqual(lookups, ['Work', 'Work']);
});

test('GitLab enterprise agent operations use the explicit provider and selected profile', async () => {
  const requests = [];
  const forge = new ForgeService({
    getToken: async (provider, host, profile) => {
      assert.deepEqual({ provider, host, profile }, { provider: 'gitlab', host: 'code.company.test', profile: 'Work' });
      return 'company-secret';
    },
    approve: async () => true,
    fetchImpl: async (url, options) => { requests.push({ url, options }); return response(url.includes('/issues?') ? [] : { web_url: 'https://code.company.test/request/1' }); }
  });
  const tools = new ForgeToolService({ forgeService: forge, getBinding: () => binding('Work', 'gitlab', 'code.company.test') }).toolBundle(1, 'workspace');
  await tools.run('repo_list_issues');
  await tools.run('repo_create_change_request', { title: 'Fix', sourceBranch: 'task', targetBranch: 'main' });
  assert.equal(requests.at(-1).url, 'https://code.company.test/api/v4/projects/company%2Fproject/merge_requests');
  assert.equal(requests.at(-1).options.headers['PRIVATE-TOKEN'], 'company-secret');
});

test('changed repository bindings invalidate queued tools and pending mutation approvals', async () => {
  const current = binding('Personal');
  const forge = new ForgeService({
    getToken: async () => assert.fail('Changed approval must not read credentials'),
    approve: async () => { current.profile = 'Work'; return true; },
    fetchImpl: async () => assert.fail('Changed approval must not publish')
  });
  const tools = new ForgeToolService({ forgeService: forge, getBinding: () => current }).toolBundle(1, 'workspace');
  await assert.rejects(tools.run('repo_comment_issue', { number: 3, body: 'Comment' }), /connection changed/);
  assert.throws(() => tools.run('repo_list_issues'), /connection changed/);
});

test('rejected forge approvals return an observation without reading credentials', async () => {
  const forge = new ForgeService({ getToken: async () => assert.fail('Rejected operation read credentials'), approve: async () => false, fetchImpl: async () => assert.fail('Rejected operation published') });
  const tools = new ForgeToolService({ forgeService: forge, getBinding: () => binding('Work') }).toolBundle(1, 'workspace');
  assert.deepEqual(await tools.run('repo_create_change_request', { title: 'Fix', sourceBranch: 'task', targetBranch: 'main' }), { status: 'rejected' });
});
