const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-git-dialog-'));
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({ 'cloudcode-duck-enabled': 'false' }));
let checked = false;
let finished = false;
const timer = setTimeout(() => fail(new Error('Git sign-in dialog smoke timed out.')), 60000);
function fail(error) { if (finished) return; finished = true; clearTimeout(timer); console.error(error.stack || error); app.exit(1); }
process.on('unhandledRejection', fail);
app.on('browser-window-created', (_event, window) => {
  window.hide(); window.webContents.setBackgroundThrottling(false);
  window.webContents.on('did-finish-load', async () => {
    if (checked || window.getBounds().width < 400) return;
    checked = true;
    try {
      const result = await window.webContents.executeJavaScript(`(async () => {
        const wait = async test => { for (let i = 0; i < 200; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('Missing Git sign-in UI: ' + test.toString() + ' | ' + document.body.innerText.slice(-2200)); };
        const button = (scope, text) => [...(scope?.querySelectorAll('button') || [])].find(value => value.textContent === text);
        (await wait(() => button(document, 'Settings'))).click();
        (await wait(() => button(document.querySelector('[aria-label="Settings categories"]'), 'Git Connections'))).click();
        const card = await wait(() => [...document.querySelectorAll('h4')].find(value => value.textContent === 'GitHub')?.parentElement.parentElement.parentElement);
        const setProfile = async name => {
          const input = card.querySelector('input[list]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, name);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(resolve => setTimeout(resolve, 50));
        };
        const signIn = async () => { (await wait(() => { const value = button(card, 'Sign in with browser'); return value && !value.disabled && value; })).click(); return wait(() => document.querySelector('[aria-labelledby="git-sign-in-title"]')); };
        const personal = await signIn();
        await wait(() => personal.textContent.includes('ABCD-1234'));
        if (!personal.textContent.includes('Personal')) throw new Error('Wrong login profile');
        await wait(() => personal.textContent.includes('Personal connected as personal-account'));
        button(personal, 'Close').click();
        await setProfile('Work');
        const cancel = await signIn();
        await wait(() => cancel.textContent.includes('ABCD-1234'));
        button(cancel, 'Cancel sign-in').click();
        await wait(() => cancel.textContent.includes('cancelled'));
        button(cancel, 'Close').click();
        const company = await signIn();
        await wait(() => company.textContent.includes('Work connected as company-account'));
        button(company, 'Close').click();
        const personalState = await window.cloudCodeDesktop.gitConnectionStatus({ provider: 'github', host: 'github.com', profile: 'Personal' });
        const companyState = await window.cloudCodeDesktop.gitConnectionStatus({ provider: 'github', host: 'github.com', profile: 'Work' });
        await window.cloudCodeDesktop.disconnectGit({ provider: 'github', host: 'github.com', profile: 'Work' });
        const stillPersonal = await window.cloudCodeDesktop.gitConnectionStatus({ provider: 'github', host: 'github.com', profile: 'Personal' });
        const disconnected = await window.cloudCodeDesktop.gitConnectionStatus({ provider: 'github', host: 'github.com', profile: 'Work' });
        return { personal: personalState.account, company: companyState.account, stillPersonal: stillPersonal.authenticated, disconnected: disconnected.authenticated, secretsAbsent: !document.body.textContent.includes('fixture-private-') };
      })()`);
      assert.deepEqual(result, { personal: 'personal-account', company: 'company-account', stillPersonal: true, disconnected: false, secretsAbsent: true });
      finished = true; clearTimeout(timer); console.log(JSON.stringify({ status: 'passed', gitBrowserDialog: result, cancelledSignIn: true }));
      for (const item of BrowserWindow.getAllWindows()) item.close();
    } catch (error) { fail(error); }
  });
});
async function start() {
  const { ForgeRuntimeManager, ForgeService } = await import(pathToFileURL(path.resolve(__dirname, '../desktop/forge-service.mjs')).href);
  ForgeRuntimeManager.prototype.status = async provider => ({ provider, installed: true, version: 'fixture' });
  ForgeRuntimeManager.prototype.token = async () => '';
  let calls = 0;
  ForgeRuntimeManager.prototype.auth = async function (_provider, _host, options) {
    const index = ++calls;
    options.onProgress({ code: 'ABCD-1234', url: 'https://github.com/login/device' });
    await new Promise((resolve, reject) => {
      const delay = setTimeout(resolve, 750);
      options.signal.addEventListener('abort', () => { clearTimeout(delay); reject(options.signal.reason); }, { once: true });
    });
    await options.saveToken(index === 1 ? 'fixture-private-personal' : 'fixture-private-company');
  };
  ForgeService.prototype.status = async function (connection) {
    const token = await this.getToken(connection.provider, connection.host, connection.profile);
    if (!token) throw new Error('Sign in first.');
    return { ...connection, authenticated: true, account: token.endsWith('personal') ? 'personal-account' : 'company-account' };
  };
  await import(pathToFileURL(path.resolve(__dirname, '../desktop/main.mjs')).href);
}
start().catch(fail);
