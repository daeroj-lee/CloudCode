const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-repo-browser-'));
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({
  'cloudcode-workspaces-v1': JSON.stringify([{ id: '12345678-abcd', name: 'Repository QA', kind: 'local', host: '', path: root }]),
  'cloudcode-repo-profile-github-github.com': 'Work'
}));
let checked = false;
const timer = setTimeout(() => fail(new Error('Repository browser test timed out')), 45000);
function fail(error) { console.error(error.stack || error); clearTimeout(timer); app.exit(1); }
process.on('unhandledRejection', fail);
app.on('browser-window-created', (_event, window) => {
  window.hide(); window.webContents.setBackgroundThrottling(false);
  window.webContents.on('did-finish-load', async () => {
    if (checked || window.getBounds().width < 400) return;
    checked = true;
    try {
      const calls = [], mutations = []; let mutationError = '', delayIssue = false; 
      const { AgentLoop } = await import(pathToFileURL(path.resolve(__dirname, '../desktop/agent-loop.mjs')).href);
      const approvals = new AgentLoop({ terminalManager: { snapshot: () => ({ backend: 'local' }) }, commandExecution: { execute: async () => ({}) } });
      approvals.on('approval', request => window.webContents.send('cloudcode-agent:approval-required', request));
      ipcMain.removeAllListeners('cloudcode-agent:approval-response');
      ipcMain.on('cloudcode-agent:approval-response', (event, id, approved) => { event.returnValue = { ok: true, value: approvals.resolveApproval(event.sender.id, id, approved) }; });
      ipcMain.removeHandler('cloudcode-git:clone');
      ipcMain.handle('cloudcode-git:clone', async () => ({ ok: true, value: await approvals.requestApproval(window.webContents.id, { action: 'repository_mutation', summary: 'Clone fixture with Work profile' }) ? { id: 'fixture-clone', name: 'clone', kind: 'local', path: root, host: '' } : { status: 'rejected' } }));
      const mock = (channel, handler) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, async (_event, ...args) => ({ ok: true, value: await handler(...args) })); };
      ipcMain.removeHandler('cloudcode-forge:mutate');
      ipcMain.handle('cloudcode-forge:mutate', async (_event, connection, operation, data) => {
        calls.push(connection); mutations.push({ operation, data });
        const approved = await approvals.requestApproval(window.webContents.id, { action: 'forge_mutation', summary: `Create ${connection.provider} request with ${connection.profile}` });
        if (!approved) return { ok: true, value: { status: 'rejected' } };
        if (mutationError) return { ok: false, error: mutationError };
        return { ok: true, value: { number: 9, iid: 9 } };
      });
      mock('cloudcode-git:profiles', () => ['Default', 'Personal', 'Work']);
      mock('cloudcode-git:connection-status', connection => ({ authenticated: true, account: connection.profile === 'Work' ? 'company-account' : 'personal-account' }));
      mock('cloudcode-forge:repositories', (connection, page) => { calls.push(connection); if (page === 2) return { repositories: [{ id: 'repo-2', name: 'example-org/Older-Repository', url: 'https://github.com/example-org/Older-Repository.git', branch: 'main' }, ...Array.from({ length: 16 }, (_, i) => ({ id: `extra-${i}`, name: `example-org/Fixture-${i}`, branch: 'main' }))], nextPage: null }; return { repositories: [{ id: 'repo-1', name: 'example-org/example-services', url: 'https://github.com/example-org/example-services.git', branch: 'main', private: true }], nextPage: 2 }; });
      mock('cloudcode-forge:issues', () => [{ id: 'issue-7', number: 7, title: 'Fix fixture', state: 'open' }]);
      mock('cloudcode-forge:issue', async connection => { calls.push(connection); if (delayIssue) await new Promise(resolve => setTimeout(resolve, 200)); return { id: 'issue-7', number: 7, title: 'Fix fixture', body: 'Issue detail fixture', comments: [{ id: 'comment-1', author: 'reviewer', body: 'Expected fixture comment' }] }; });
      mock('cloudcode-forge:change-requests', connection => { calls.push(connection); return { requests: [{ id: 'pr-9', number: 9, title: 'PR fixture', sourceBranch: 'fix', targetBranch: 'main', state: 'open', author: 'reviewer' }], nextPage: null }; });
      mock('cloudcode-forge:change-request', connection => { calls.push(connection); return { number: 9, title: 'PR fixture', body: 'Expected PR detail', url: 'https://github.com/example-org/example-services/pull/9', comments: [] }; });
      await window.webContents.executeJavaScript(`(async () => {
        const wait = async fn => { for(let i=0;i<180;i++){const value=fn();if(value)return value;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Missing repository UI: '+fn.toString()+' | '+document.body.innerText.slice(0,2200)); };
        const button = text => [...document.querySelectorAll('button')].find(item=>item.textContent.trim()===text && item.getClientRects().length);
        (await wait(()=>document.querySelector('.workspace-entry[title="Repository QA"]'))).click();
        (await wait(()=>button('GitHub'))).click();
        await wait(()=>document.body.innerText.includes('Account: company-account'));
        if(document.querySelector('[aria-label="Connection profile"]').value!=='Work')throw new Error('Company profile not restored');
        await wait(()=>button('Search repositories') && !button('Search repositories').disabled);
        button('Search repositories').click();
        await wait(()=>document.body.innerText.includes('example-org/Older-Repository'));
        const search = document.querySelector('[aria-label="Search repositories"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'example-org/'); search.dispatchEvent(new Event('input',{bubbles:true}));
        const list = document.querySelector('[data-repository-list]'); list.scrollTop=180; list.dispatchEvent(new Event('scroll'));
        await new Promise(resolve=>setTimeout(resolve,80));
        (await wait(()=>button('Pull Requests'))).click();
        (await wait(()=>[...document.querySelectorAll('button')].find(item=>item.textContent.includes('#9 PR fixture')))).click();
        await wait(()=>document.body.innerText.includes('Expected PR detail'));
        if(button('Search repositories') || button('Clone and edit')) throw new Error('Repository browser did not collapse');
        if([...document.querySelectorAll('.pull-requests button')].some(item=>item.textContent.includes('#9 PR fixture'))) throw new Error('Request list stacked below detail');
        button('Back to pull requests').click();
        button('New pull request').click();
        const form = await wait(()=>document.querySelector('[aria-label="New pull request"]'));
        const input = (label, value) => { const node=[...form.querySelectorAll('label')].find(item=>item.textContent===label).querySelector('input,textarea'); const setter=Object.getOwnPropertyDescriptor(node.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set; setter.call(node,value); node.dispatchEvent(new Event('input',{bubbles:true})); };
        input('Title','Fixture new request'); input('Source branch','fix'); input('Target branch','main'); input('Description','Actual test results');
        if(!form.querySelector('input[type="checkbox"]').checked) throw new Error('Draft was not default');
        button('Request approval').click();
        await wait(()=>document.querySelector('[aria-label="Repository action approval"]'));
        button('Reject').click();
        await wait(()=>form.innerText.includes('Publishing was rejected'));
        if(![...form.querySelectorAll('input')].some(item=>item.value==='Fixture new request')) throw new Error('Rejected draft lost');
      })()`);
      for (const reason of ['Permission denied', 'Source branch not found', 'A pull request already exists']) {
        mutationError = reason;
        await window.webContents.executeJavaScript(`(async () => {
          const wait = async fn => { for(let i=0;i<180;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Missing approval/error'); };
          const button = text => [...document.querySelectorAll('button')].find(item=>item.textContent.trim()===text && item.getClientRects().length);
          button('Request approval').click(); await wait(()=>document.querySelector('[aria-label="Repository action approval"]')); button('Approve').click();
          await wait(()=>document.querySelector('[aria-label="New pull request"]').innerText.includes(${JSON.stringify(reason)}));
        })()`);
      }
      mutationError = ''; delayIssue = true;
      await window.webContents.executeJavaScript(`(async () => {
        const wait = async fn => { for(let i=0;i<180;i++){const value=fn();if(value)return value;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Missing repository UI: '+fn.toString()); };
        const button = text => [...document.querySelectorAll('button')].find(item=>item.textContent.trim()===text && item.getClientRects().length);
        document.querySelector('[aria-label="New pull request"] input[type="checkbox"]').click();
        button('Request approval').click(); await wait(()=>document.querySelector('[aria-label="Repository action approval"]')); button('Approve').click();
        await wait(()=>document.body.innerText.includes('Expected PR detail') && !document.querySelector('[aria-label="New pull request"]'));
        button('Back to repositories').click();
        await wait(()=>button('Search repositories'));
        if(document.querySelector('[aria-label="Search repositories"]').value!=='example-org/') throw new Error('Search was lost');
        if(document.querySelector('[data-repository-list]').scrollTop!==180) throw new Error('Repository scroll was lost');
        if(!document.body.innerText.includes('example-org/Older-Repository')) throw new Error('Loaded repositories lost');
        button('Issues').click();
        (await wait(()=>[...document.querySelectorAll('button')].find(item=>item.textContent.includes('#7 Fix fixture')))).click();
        await wait(()=>button('Back to issues'));
        button('Back to issues').click();
        await new Promise(resolve=>setTimeout(resolve,300));
        if(document.body.innerText.includes('Expected fixture comment')) throw new Error('Late issue response replaced list');
        (await wait(()=>[...document.querySelectorAll('button')].find(item=>item.textContent.includes('#7 Fix fixture')))).click();
        await wait(()=>document.body.innerText.includes('Expected fixture comment'));
        button('Clone repository and work on this issue').click();
        await wait(()=>document.querySelector('input[placeholder="https://github.com/owner/repository.git"]')?.value==='https://github.com/example-org/example-services.git');
        button('Validate and clone').click();
        await wait(()=>document.querySelector('[aria-label="Repository action approval"]'));
        button('Reject').click();
        await wait(()=>!document.querySelector('[aria-label="Repository action approval"]'));
        await wait(()=>!button('Validate and clone').disabled);
        button('Cancel').click();
        button('Back to repositories').click();
        const provider=await wait(()=>document.querySelector('[aria-label="Repository provider"]'));
        provider.value='gitlab'; provider.dispatchEvent(new Event('change',{bubbles:true}));
        await wait(()=>button('Merge Requests') && !button('Merge Requests').disabled); button('Merge Requests').click();
        await wait(()=>button('New merge request') && !button('New merge request').disabled); button('New merge request').click();
        const mr=await wait(()=>document.querySelector('[aria-label="New merge request"]'));
        for(const [label,value] of [['Title','GitLab fixture'],['Source branch','fix'],['Target branch','main']]) {
          const input=[...mr.querySelectorAll('label')].find(item=>item.textContent===label).querySelector('input');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true}));
        }
        button('Request approval').click(); await wait(()=>document.querySelector('[aria-label="Repository action approval"]')); button('Approve').click();
        await wait(()=>document.body.innerText.includes('Expected PR detail') && !document.querySelector('[aria-label="New merge request"]'));
        button('Back to repositories').click();
        const github=await wait(()=>document.querySelector('[aria-label="Repository provider"]'));
        github.value='github'; github.dispatchEvent(new Event('change',{bubbles:true}));
        await wait(()=>document.body.innerText.includes('Account: company-account'));
        button('Git Connections').click();
        await wait(()=>document.querySelector('[aria-label="Settings categories"]'));
        await wait(()=>[...document.querySelectorAll('input[list]')].some(item=>item.value==='Work'));
      })()`);
      assert.equal(mutations.length, 6); assert.equal(mutations[0].data.draft, true); assert.equal(mutations[4].data.draft, false); assert.ok(mutations.every(item => item.operation === 'change-request' && item.data.repository === 'example-org/example-services'));
      assert.ok(calls.length >= 2); assert.ok(calls.filter(connection => connection.provider === 'github').every(connection => connection.profile === 'Work'));
      console.log(JSON.stringify({ status: 'passed', companyProfilePreserved: true, repositoriesAutoLoaded: true, issueDetailsOpened: true, cloneIssuePrepared: true, credentialsSeparated: true, searchAcrossPages: true, cloneApprovalVisibleOutsideChat: true, rejectedClonePreserved: true, focusedNavigation: true, newRequestApproval: true, rejectedDraftPreserved: true, providerErrorsVisible: true, readyRequestOpened: true, gitlabCreation: true, staleIssueDiscarded: true, searchAndScrollPreserved: true }));
      clearTimeout(timer); for (const item of BrowserWindow.getAllWindows()) item.close();
    } catch (error) { console.error(await window.webContents.executeJavaScript('document.body.innerText.slice(-3500)').catch(() => 'no renderer')); fail(error); }
  });
});
import(pathToFileURL(path.resolve(__dirname, '../desktop/main.mjs')).href).catch(fail);
