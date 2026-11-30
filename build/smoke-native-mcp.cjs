const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const path = require('node:path'), os = require('node:os');
app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'cloudcode-mcp-ui-')));
const initial = name => ({ id: 'mcp:' + name, name, transport: 'http', url: 'https://example.com/mcp', command: '', args: [], hasToken: true, status: 'disconnected', tools: [] });
let servers = [initial('Personal'), initial('Work')], reject = true, calls = 0;
ipcMain.handle('rust-ui:command', (_event, command, args = {}) => {
  if (command === 'mcp_connections') return servers;
  if (command === 'mcp_save') { if (reject) throw new Error('MCP save cancelled; existing connections were preserved.'); assert.equal(args.token, 'fixture-secret'); calls++; servers.push({ ...args.server, hasToken: true, status: 'disconnected', tools: [] }); return; }
  if (command === 'mcp_connect') { const server = servers.find(s => s.id === args.serverId); server.status = 'connected'; server.tools = [{ name: '<img onerror=alert(1)>', description: 'fixture tool' }]; return; }
  if (command === 'mcp_disconnect') { servers.find(s => s.id === args.serverId).status = 'disconnected'; return; }
  throw new Error('Unexpected MCP command: ' + command);
});
const deadline = setTimeout(() => app.exit(1), 30000);
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1100, height: 900, webPreferences: { preload: path.join(__dirname, 'rust-ui-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  try {
    await window.loadFile(path.resolve(__dirname, '../dist-rust/index.rust.html'), { query: { mcp: '1' } });
    await window.webContents.executeJavaScript(`(async()=>{
      const wait=async fn=>{for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('Missing MCP UI: '+fn.toString());};
      const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent===text);
      const edit=(name,value)=>{const field=document.querySelector('[aria-label="'+name+'"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value);field.dispatchEvent(new Event('input',{bubbles:true}));};
      await wait(()=>document.body.textContent.includes('Work'));
      edit('MCP server name','Additional connection');edit('MCP server URL','https://example.net/mcp');edit('MCP bearer token','fixture-secret');
      button('Save MCP server').click();await wait(()=>document.body.textContent.includes('MCP save cancelled'));
      if(document.querySelector('[aria-label="MCP bearer token"]').value)throw Error('Rejected save retained the token field');
      if(document.querySelector('[aria-label="MCP server name"]').value!=='Additional connection')throw Error('Rejected save lost nonsecret settings');
    })()`);
    assert.equal(servers.length, 2); reject = false;
    await window.webContents.executeJavaScript(`(async()=>{
      const edit=(name,value)=>{const f=document.querySelector('[aria-label="'+name+'"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(f,value);f.dispatchEvent(new Event('input',{bubbles:true}));};
      edit('MCP bearer token','fixture-secret');await new Promise(r=>setTimeout(r,20));[...document.querySelectorAll('button')].find(b=>b.textContent==='Save MCP server').click();
      for(let i=0;i<150&&document.querySelectorAll('article').length!==3;i++)await new Promise(r=>setTimeout(r,20));
      if(document.querySelectorAll('article').length!==3)throw Error('MCP save did not preserve other profiles');
      [...document.querySelectorAll('button')].find(b=>b.textContent==='Connect and discover').click();
      for(let i=0;i<100&&!document.body.textContent.includes('fixture tool');i++)await new Promise(r=>setTimeout(r,20));
      if(!document.body.textContent.includes('fixture tool')||document.querySelector('img[onerror]'))throw Error('MCP tool text was missing or unsafe');
    })()`);
    assert.equal(calls, 1); assert.deepEqual(servers.slice(0, 2).map(s => s.name), ['Personal', 'Work']);
    console.log('Native MCP UI passed: preserved connections, rejected-save draft, immediate token clearing, explicit discovery and escaped tool metadata.'); clearTimeout(deadline); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(deadline); app.exit(1); }
});
