const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-chat-ui-'));
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({ 'cloudcode-workspaces-v1': JSON.stringify([{ id:'12345678-abcd',name:'Chat QA',kind:'local',host:'',path:root }]) }));
let checked = false, finished = false;
const deadline = setTimeout(() => fail(new Error('Chat UI verification timed out.')), 60000);
function fail(error) { if (finished) return; finished = true; clearTimeout(deadline); console.error(error.stack || error); app.exit(1); }
process.on('unhandledRejection', fail);
app.on('browser-window-created', (_event, window) => {
  window.hide(); window.webContents.setBackgroundThrottling(false);
  window.webContents.on('before-input-event',event=>event.preventDefault());
  window.webContents.on('did-finish-load', async () => {
    if (checked || window.getBounds().width < 400) return;
    checked = true;
    try {
      const original = ipcMain.listeners('cloudcode-chat:rename')[0];
      ipcMain.removeAllListeners('cloudcode-chat:rename');
      ipcMain.on('cloudcode-chat:rename', (event, ...args) => { if (args[2] === 'FailSave') event.returnValue = { ok:false,error:'Fixture disk failure' }; else original(event, ...args); });
      const result = await window.webContents.executeJavaScript(`(async () => {
        const wait = async test => { for(let i=0;i<150;i++){const value=test();if(value)return value;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Missing chat UI: '+test.toString()+'; title='+document.querySelector('.ai-chat-titlebar')?.textContent+'; field='+document.querySelector('.ai-chat-titlebar input')?.value); };
        const settle = () => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const edit = async value => { (await wait(()=>document.querySelector('.ai-chat-titlebar .chat-title-pencil'))).click();const field=await wait(()=>document.querySelector('.ai-chat-titlebar input[aria-label="Chat name"]'));await settle();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value);field.dispatchEvent(new Event('input',{bubbles:true}));await settle();return field; };
        const key = async (field,value) => { field.dispatchEvent(new KeyboardEvent('keydown',{key:value,bubbles:true}));await settle(); };
        (await wait(()=>document.querySelector('.workspace-entry[title="Chat QA"]'))).click(); await settle();
        const composer=await wait(()=>document.querySelector('.ai-composer-input'));
        const editMessage=await wait(()=>document.querySelector('[aria-label="Edit your message"]'));const selectedMessage=editMessage.closest('.chat-message')?.textContent.match(/Message ([0-9]+)/)?.[1];if(selectedMessage===undefined)throw new Error('Selected message fixture missing');editMessage.click();await settle();
        const messageField=await wait(()=>document.querySelector('[aria-label="Edit sent message"]'));
        if(messageField.value!==('Message '+selectedMessage+' ').repeat(100))throw new Error('Message editor did not load the selected message exactly');
        messageField.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await settle();
        await wait(()=>!document.querySelector('[aria-label="Edit sent message"]'));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(composer,'Keep this draft');composer.dispatchEvent(new Event('input',{bubbles:true}));
        let field=await edit('   '); await key(field,'Enter'); await wait(()=>document.querySelector('.chat-title-error')?.textContent.includes('Enter a chat name'));
        await key(field,'Escape');
        field=await edit('Deployment notes');await key(field,'Enter');await wait(()=>document.querySelector('.ai-chat-titlebar .chat-title-button')?.textContent==='Deployment notes');
        if(document.querySelector('.ai-composer-input')!==composer||composer.value!=='Keep this draft')throw new Error('Rename remounted chat or lost draft');
        field=await edit('Unsaved');await key(field,'Escape');
        field=await edit('Blur draft');composer.focus();await settle();
        await wait(()=>document.querySelector('.ai-chat-titlebar .chat-title-button')?.textContent==='Deployment notes');
        field=await edit('FailSave');await key(field,'Enter');await wait(()=>document.querySelector('.chat-title-error')?.textContent.includes('Fixture disk failure'));
        if(document.querySelector('input[aria-label="Chat name"]').value!=='FailSave')throw new Error('Save failure lost draft');await key(field,'Escape');
        const sidebar=document.querySelector('.workspace-chat-entry');sidebar.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
        field=await wait(()=>document.querySelector('.workspace-chat-row input[aria-label="Chat name"]'));await settle();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'A'.repeat(64));field.dispatchEvent(new Event('input',{bubbles:true}));await settle();await key(field,'Enter');
        await wait(()=>document.querySelector('.ai-chat-titlebar .chat-title-button')?.textContent==='A'.repeat(64));
        const saved=window.cloudCodeDesktop.listChats('12345678-abcd').find(chat=>chat.id==='main');
        const scroll=document.querySelector('[aria-label="AI conversation"]');scroll.scrollTop=100;scroll.dispatchEvent(new Event('scroll'));await settle();const before=scroll.scrollTop;
        const view=[...document.querySelectorAll('.workspace-viewbar button')];view.find(button=>button.textContent==='Code').click();await settle();view.find(button=>button.textContent==='Chat').click();await settle();
        if(Math.abs(scroll.scrollTop-before)>2)throw new Error('View switch changed conversation scroll');
        document.querySelector('.chat-actions summary').click();await settle();
        if(!document.querySelector('[aria-label="Chat actions menu"]'))throw new Error('Chat actions missing');
        return { title:saved.title,messages:window.cloudCodeDesktop.loadChatHistory('12345678-abcd','main').messages.length,composerPreserved:true,scrollPreserved:true,saveFailureHandled:true,cancelHandled:true };
      })()`);
      assert.equal(result.title, 'A'.repeat(64)); assert.equal(result.messages, 30);
      await window.webContents.reload();
      await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
      const persisted = await window.webContents.executeJavaScript(`new Promise((resolve,reject)=>{let attempts=0;const timer=setInterval(()=>{if(document.querySelector('.ai-chat-titlebar .chat-title-button')?.textContent==='A'.repeat(64)){clearInterval(timer);resolve(true);}else if(++attempts>100){clearInterval(timer);reject(new Error('Title not restored'));}},30);})`);
      assert.equal(persisted,true); console.log(JSON.stringify({status:'passed',chatUi:result,reloadPreserved:true}));
      finished=true;clearTimeout(deadline);for(const item of BrowserWindow.getAllWindows())item.close();
    } catch(error){fail(error);}
  });
});
async function start(){
  const {saveWorkspaceChat}=await import(pathToFileURL(path.resolve(__dirname,'../desktop/workspace-chat.mjs')).href);
  saveWorkspaceChat(root,'12345678-abcd',{messages:Array.from({length:30},(_,i)=>({role:i%2?'assistant':'user',content:('Message '+i+' ').repeat(100)})),usage:{}});
  await import(pathToFileURL(path.resolve(__dirname,'../desktop/main.mjs')).href);
}
start().catch(fail);
