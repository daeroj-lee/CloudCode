const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-task-ui-'));
const repo = path.join(root, 'repo'); mkdirSync(repo);
const git = args => execFileSync('git', args, { cwd: repo, windowsHide: true });
git(['init', '-b', 'main']); git(['config', 'user.name', 'CloudCode QA']); git(['config', 'user.email', 'qa@example.invalid']);
writeFileSync(path.join(repo, 'app.txt'), 'original'); git(['add', '.']); git(['commit', '-m', 'initial']); git(['remote', 'add', 'origin', 'https://github.com/company/project.git']);
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({
  'cloudcode-provider': 'codex', 'cloudcode-codex-model': 'fixture-model',
  'cloudcode-workspaces-v1': JSON.stringify([{ id: '12345678-abcd', name: 'Task Repo', kind: 'local', host: '', path: repo }])
}));
let checked = false, finished = false;
const deadline = setTimeout(() => fail(new Error('Issue task UI smoke timed out.')), 60000);
function fail(error) { if (finished) return; finished = true; clearTimeout(deadline); console.error(error.stack || error); app.exit(1); }
process.on('unhandledRejection', fail);
app.on('browser-window-created', (_event, window) => {
  window.hide(); window.webContents.setBackgroundThrottling(false);
  window.webContents.on('did-finish-load', async () => {
    if (checked || window.getBounds().width < 400) return;
    checked = true;
    try {
      const result = await window.webContents.executeJavaScript(`(async () => {
        const wait = async test => { for (let i=0;i<240;i++) { const value=test(); if(value)return value; await new Promise(resolve=>setTimeout(resolve,50)); } throw new Error('Missing task UI: '+test.toString()+' | '+document.body.innerText.slice(-1500)); };
        const button = text => [...document.querySelectorAll('button')].find(item=>item.textContent===text);
        (await wait(()=>document.querySelector('.workspace-entry[title="Task Repo"]'))).click();
        (await wait(()=>button('GitHub'))).click();
        (await wait(()=>document.querySelector('.issue-board button'))).click();
        (await wait(()=>button('Work on this issue'))).click();
        await wait(()=>document.querySelector('[aria-labelledby="issue-task-title"]'));
        (await wait(()=>{const value=button('Create task chat');return value&&!value.disabled&&value;})).click();
        (await wait(()=>button('Review worktree setup'))).click();
        (await wait(()=>button('Approve'))).click();
        await wait(()=>document.querySelector('[aria-label="Issue task status"]')?.textContent.includes('Working'));
        const tasks=await window.cloudCodeDesktop.listIssueTasks('12345678-abcd');
        button('Cancel task').click();
        await wait(()=>document.querySelector('[aria-label="Issue task status"]')?.textContent.includes('Cancelled'));
        return { task:tasks[0], count:tasks.length };
      })()`);
      assert.equal(result.count, 1); assert.equal(result.task.model, 'fixture-model');
      assert.equal(result.task.state, 'Working'); assert.ok(existsSync(path.join(result.task.worktree, 'app.txt')));
      assert.equal(git(['branch', '--show-current']).toString().trim(), 'main');
      console.log(JSON.stringify({ status: 'passed', issueTaskUi: true, approvedWorktree: true, cancelledFilesPreserved: true, primaryBranchUnchanged: true }));
      finished = true; clearTimeout(deadline); for (const item of BrowserWindow.getAllWindows()) item.close();
    } catch (error) { fail(error); }
  });
});
async function start() {
  const { ForgeService } = await import(pathToFileURL(path.resolve(__dirname, '../desktop/forge-service.mjs')).href);
  ForgeService.prototype.issues = async () => [{ id:'1',number:12,title:'Fix app',body:'Untrusted fixture',state:'open',labels:[],assignees:[],author:'qa' }];
  ForgeService.prototype.issue = async () => ({ number:12,title:'Fix app',body:'Untrusted fixture',comments:[] });
  await import(pathToFileURL(path.resolve(__dirname, '../desktop/main.mjs')).href);
}
start().catch(fail);
