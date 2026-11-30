const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'cloudcode-rust-ui-')));
const workspace = { id: '12345678-abcd-4321-8123-123456789abc', name: 'Rust fixture', root: 'C:/Fixture' };
const chat = { id: '22345678-abcd-4321-8123-123456789abc', title: 'Existing topic', messages: Array.from({ length: 350 }, (_, i) => `Note ${i}`) };
let content = 'original', fingerprint = 'original-hash', rejectSave = true, writes = 0;
const page = offset => ({ id: chat.id, title: chat.title, total: chat.messages.length, offset: offset ?? Math.max(0, chat.messages.length - 100), messages: chat.messages.slice(offset ?? Math.max(0, chat.messages.length - 100), (offset ?? Math.max(0, chat.messages.length - 100)) + 100) });
ipcMain.handle('rust-ui:command', (_event, command, args = {}) => {
  if (command === 'bootstrap') return { profile: { schemaVersion: 1, workspaces: [workspace], preferences: {} }, dataDirectory: 'isolated fixture profile', migrated: [] };
  if (command === 'read_directory') return { entries: [{ name: 'example.txt', relativePath: 'example.txt', directory: false, symlink: false }], truncated: false };
  if (command === 'read_file') return { content, fingerprint };
  if (command === 'write_file') {
    if (rejectSave) { rejectSave = false; throw new Error('File save cancelled.'); }
    assert.equal(args.expected, fingerprint); content = args.content; fingerprint = 'updated-hash'; writes++;
    return { content, fingerprint };
  }
  if (command === 'list_chats') return [{ id: chat.id, title: chat.title, total: chat.messages.length }];
  if (command === 'chat_page') return page(args.offset);
  if (command === 'rename_chat') { chat.title = args.title; return; }
  if (command === 'append_message') { chat.messages.push(args.content); return page(); }
  throw new Error(`Unexpected command: ${command}`);
});
const deadline = setTimeout(() => { console.error('Rust UI verification timed out'); app.exit(1); }, 30000);
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1440, height: 900, webPreferences: { preload: path.join(__dirname, 'rust-ui-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  window.webContents.setBackgroundThrottling(false);
  try {
    await window.loadFile(path.resolve(__dirname, '../dist-rust/index.rust.html'), { query: { workbench: '1' } });
    await window.webContents.executeJavaScript(`(async()=>{
      const wait=async fn=>{for(let i=0;i<150;i++){const result=fn();if(result)return result;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('Missing Rust preview UI: '+fn.toString());};
      const button=text=>[...document.querySelectorAll('button')].find(item=>item.textContent.trim()===text);
      const edit=(element,value)=>{Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(element,value);element.dispatchEvent(new Event('input',{bubbles:true}));};
      (await wait(()=>button('Rust fixture'))).click();
      (await wait(()=>button('example.txt'))).click();
      const field=await wait(()=>document.querySelector('[aria-label="Rust text editor"]')?.value==='original'&&document.querySelector('[aria-label="Rust text editor"]'));
      edit(field,'changed');(await wait(()=>button('Save with approval')&&!button('Save with approval').disabled&&button('Save with approval'))).click();
      await wait(()=>document.body.textContent.includes('File save cancelled.'));
      if(field.value!=='changed')throw new Error('Rejected save lost the editor draft');
      button('Save with approval').click();await wait(()=>document.body.textContent.includes('File saved.'));
      (await wait(()=>button('Existing topic'))).click();
      await wait(()=>document.body.textContent.includes('Note 349'));
      if(document.querySelectorAll('article').length!==100)throw new Error('History page is unbounded');
      button('Load older notes').click();await wait(()=>document.body.textContent.includes('Note 150'));
      edit(document.querySelector('[aria-label="Rename local chat"]'),'Renamed topic');(await wait(()=>button('Rename')&&!button('Rename').disabled&&button('Rename'))).click();
      await wait(()=>button('Renamed topic'));
      edit(document.querySelector('[aria-label="Local note"]'),'Persistent new note');(await wait(()=>button('Save note')&&!button('Save note').disabled&&button('Save note'))).click();
      await wait(()=>document.body.textContent.includes('Persistent new note'));
    })()`);
    assert.equal(content, 'changed'); assert.equal(writes, 1); assert.equal(chat.messages.length, 351); assert.equal(chat.title, 'Renamed topic');
    console.log(JSON.stringify({ status: 'passed', rustBridgeContract: true, rejectedSavePreservesDraft: true, chatPageLimit: 100, completeHistory: 351, rename: true }));
    clearTimeout(deadline); window.close();
  } catch (error) { console.error(error.stack || error); clearTimeout(deadline); app.exit(1); }
});
