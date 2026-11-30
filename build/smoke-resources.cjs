const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const os = require('node:os');
const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-resources-'));
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({ 'cloudcode-workspaces-v1': JSON.stringify([{ id: '12345678-abcd', name: 'Resource QA', kind: 'local', host: '', path: root }]) }));
let checked = false;
const timer = setTimeout(() => fail(new Error('Resource UI test timed out')), 60000);
function fail(error) { console.error(error.stack || error); clearTimeout(timer); app.exit(1); }
process.on('unhandledRejection', fail);
app.on('browser-window-created', (_event, window) => {
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('did-finish-load', async () => {
    if (checked || window.getBounds().width < 400) return;
    checked = true;
    try {
      window.showInactive();
      let scans = 0;
      ipcMain.removeHandler('cloudcode-workspace:list-files');
      ipcMain.handle('cloudcode-workspace:list-files', () => { scans++; return { ok: true, value: { entries: Array.from({ length: 5000 }, (_, index) => ({ path: `fixture-${index}.txt`, type: 'file', size: 20 })) } }; });
      await window.webContents.executeJavaScript(`(async () => {
        const wait = async fn => { for(let i=0;i<200;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Resource UI missing: '+fn.toString()); };
        window.cloudCodeDesktop.saveChatHistory('12345678-abcd','main',{messages:Array.from({length:350},(_,index)=>({role:index%2?'assistant':'user',content:'Resource message '+index})),usage:{}});
        document.querySelector('.workspace-entry[title="Resource QA"]').click();
        await wait(()=>document.body.innerText.includes('Resource message 349'));
        if(document.querySelectorAll('.chat-message').length>100)throw new Error('Chat DOM is unbounded');
        const older=[...document.querySelectorAll('button')].find(item=>item.textContent==='Load older messages');
        if(!older)throw new Error('History paging missing');older.click();
        await wait(()=>document.body.innerText.includes('Return to latest messages'));
        if(window.cloudCodeDesktop.loadChatHistory('12345678-abcd','main').messages.length!==350)throw new Error('History was truncated');
        [...document.querySelectorAll('button')].find(item=>item.textContent==='Return to latest messages').click();
        await wait(()=>document.querySelectorAll('[data-panel="explorer"] [data-virtual-row]').length>0);
        if(document.querySelectorAll('[data-panel="explorer"] [data-virtual-row]').length>100)throw new Error('Explorer is not virtualized');
      })()`);
      window.webContents.send('cloudcode-terminal:data', { data: Array.from({ length: 7000 }, (_, index) => `RESOURCE_LINE_${index}`).join('\n') });
      await window.webContents.executeJavaScript(`(async () => {
        await new Promise(resolve=>setTimeout(resolve,300));
        const input=document.querySelector('[aria-label="Search terminal output"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'RESOURCE_LINE_6999');input.dispatchEvent(new Event('input',{bubbles:true}));
        for(let i=0;i<100;i++){if(document.querySelector('.terminal-screen')?.textContent.includes('RESOURCE_LINE_6999'))break;await new Promise(resolve=>setTimeout(resolve,25));}
        if(!document.querySelector('.terminal-screen')?.textContent.includes('RESOURCE_LINE_6999'))throw new Error('Latest output was lost: '+document.querySelector('.terminal-match-count')?.textContent+' | '+document.querySelector('.terminal-screen')?.textContent.slice(-800));
        const counts=document.querySelector('.terminal-match-count').textContent.split('/').map(Number);
        if(counts[1]>5000)throw new Error('Scrollback exceeded limit');
        if(document.querySelectorAll('.terminal-line').length>100)throw new Error('Terminal DOM is unbounded');
      })()`);
      window.hide();
      await new Promise(resolve => setTimeout(resolve, 500));
      const before = scans;
      await new Promise(resolve => setTimeout(resolve, 4500));
      assert.equal(scans, before, 'Explorer polled while hidden');
      window.showInactive();
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.ok(scans > before, 'Explorer did not refresh after showing');
      console.log(JSON.stringify({ status: 'passed', fullHistory: 350, chatMountedLimit: 100, explorerRows: 5000, terminalScrollbackLimit: 5000, virtualized: true, hiddenPollingPaused: true }));
      clearTimeout(timer); for (const item of BrowserWindow.getAllWindows()) item.close();
    } catch (error) { fail(error); }
  });
});
import(pathToFileURL(path.resolve(__dirname, '../desktop/main.mjs')).href).catch(fail);
