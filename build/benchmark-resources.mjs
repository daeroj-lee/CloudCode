import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const executable = path.resolve(process.argv[2] || '');
const label = process.argv[3] || 'candidate';
const includeExpiry = process.argv.includes('--expiry');
const repetitions = Number(process.env.CLOUDCODE_BENCHMARK_RUNS || 3);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 3) throw new Error('Use one to three benchmark runs.');
const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = path.join(project, 'release', `memory-${label}`);
await mkdir(output, { recursive: true });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const awake = includeExpiry ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ResourceAwake { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }'; [ResourceAwake]::SetThreadExecutionState([uint32]2147483649) | Out-Null; try { Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue } finally { [ResourceAwake]::SetThreadExecutionState([uint32]2147483648) | Out-Null }`], { windowsHide: true, stdio: 'ignore', shell: false }) : null;
const fixture = createServer(async (req, res) => {
  let text = ''; for await (const part of req) text += part;
  const body = text ? JSON.parse(text) : {};
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'resource-fixture', digest: 'fixture' }] }));
  if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
  const probe=body.tools?.find(tool=>['capability_probe','cloudcode_probe'].includes(tool.function?.name));
  const value = { model: body.model, message: probe?{role:'assistant',content:'',tool_calls:[{type:'function',function:{name:probe.function.name,arguments:probe.function.name==='capability_probe'?{ok:true}:{value:'ok'}}}]}:{ role: 'assistant', content: 'Resource fixture completed.' }, done: true, prompt_eval_count: 5, eval_count: 3 };
  res.end(JSON.stringify(value) + (body.stream ? '\n' : ''));
});
fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');

async function run(exe, args) {
  const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  let result = ''; child.stdout.on('data', value => { result += value; }); child.stderr.on('data', value => { result += value; });
  const [code] = await once(child, 'exit');
  if (code) throw new Error(result.slice(-1000));
  return result;
}
async function connect(port) {
  for (let count = 0; count < 150; count++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = pages.find(item => item.type === 'page' && item.url.startsWith('http://127.0.0.1:'));
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl); await once(socket, 'open');
        let id = 0; const pending = new Map();
        socket.addEventListener('message', event => { const value = JSON.parse(event.data); const waiter = pending.get(value.id); if (waiter) { pending.delete(value.id); value.error ? waiter.reject(new Error(value.error.message)) : waiter.resolve(value.result); } });
        return {
          socket,
          evaluate: async expression => {
            const current = ++id;
            let timeout;
            const result = await new Promise((resolve, reject) => { timeout = setTimeout(() => { pending.delete(current); reject(new Error('Benchmark renderer request timed out')); }, 15000); pending.set(current, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject: error => { clearTimeout(timeout); reject(error); } }); socket.send(JSON.stringify({ id: current, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
            if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
            return result.result.value;
          }
        };
      }
    } catch { /* The isolated renderer is still starting. */ }
    await delay(200);
  }
  throw new Error('Benchmark renderer did not start.');
}
try {
  for (let iteration = 1; iteration <= repetitions; iteration++) {
    const profile = await mkdtemp(path.join(os.tmpdir(), `cloudcode-${label}-measure-`));
    const storage = {
      'cloudcode-workspaces-v1': JSON.stringify([{ id: '12345678-abcd', name: 'Resource benchmark', kind: 'local', host: '', path: profile }]),
      'cloudcode-provider': 'ollama',
      'cloudcode-ollama-v1': JSON.stringify({ url: `http://127.0.0.1:${fixture.address().port}`, model: 'resource-fixture' })
    };
    await writeFile(path.join(profile, 'workspace-storage.json'), JSON.stringify(storage));
    if(!process.argv.includes('--no-mcp'))await writeFile(path.join(profile, 'mcp-connectors.enc.json'), JSON.stringify([{ id: 'mcp:12345678-abcd-4321-8123-123456789abc', name: 'Resource fixture', transport: 'stdio', command: process.execPath, args: [path.join(project, 'tests/fixtures/mcp-server.mjs')], url: '', encryptedToken: '' }]));
    const portServer = createServer(); portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening'); const port = portServer.address().port; await new Promise(resolve => portServer.close(resolve));
    const child = spawn(executable, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'], { stdio: 'ignore', windowsHide: true, shell: false });
    let client;
    const sample = async scenario => {
      const target = path.join(output, `${iteration}-${scenario}.json`);
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(project, 'build/measure-private-memory.ps1'), '-Scenario', scenario, '-Samples', '3', '-IntervalSeconds', '2', '-RootProcessId', String(child.pid), '-Executable', executable, '-OutputFile', target]);
      process.stdout.write(`${label} run ${iteration}: ${scenario} measured\n`);
    };
    try {
      client = await connect(port);
      await delay(2000);
      await client.evaluate(`new Promise(resolve=>{const timer=setInterval(()=>{const entry=document.querySelector('.workspace-entry[title="Resource benchmark"]');if(entry){clearInterval(timer);entry.click();resolve(true);}},50);})`);
      await sample('startup'); await delay(3000); await sample('idle');
      await client.evaluate(`(async()=>{const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));const field=document.querySelector('.ai-composer-input');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Reply briefly for the local resource benchmark.');field.dispatchEvent(new Event('input',{bubbles:true}));await wait(100);const send=document.querySelector('.ai-composer-send')||[...document.querySelectorAll('button')].find(item=>item.textContent.trim()==='Send');if(!send||send.disabled)throw new Error('Fixture send unavailable');send.click();await wait(1500);return true;})()`);
      await sample('provider');
      const connectors = await client.evaluate('window.cloudCodeDesktop.mcpConnectors()');
      if (!process.argv.includes('--no-mcp')&&!connectors.some(item => item.status === 'connected')) throw new Error('Benchmark MCP fixture did not connect');
      await client.evaluate(`window.cloudCodeDesktop.terminalWrite("1..7000 | ForEach-Object { Write-Output ('RESOURCE_LINE_' + $_) }\\r")`);
      await delay(1500); await sample('terminal');
      if(process.argv.includes('--session-chat')){
        await client.evaluate(`(async()=>{const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));const create=[...document.querySelectorAll('.sidebar-shortcuts button')].find(b=>b.textContent==='New chat');if(!create)throw new Error('New chat control missing');create.click();for(let i=0;i<100&&!document.querySelector('.workspace-chat-entry[title="New chat"]');i++)await wait(50);if(!document.querySelector('.workspace-chat-entry[title="New chat"]'))throw new Error('Temporary chat not created');await wait(250);window.cloudCodeDesktop.saveChatHistory('12345678-abcd','main',{messages:Array.from({length:350},(_,index)=>({role:index%2?'assistant':'user',content:'Resource message '+index+' '+('sample '.repeat(100))})),usage:{}});const original=document.querySelector('.workspace-chat-entry[title="Open chat"]');if(!original)throw new Error('Original chat control missing');original.click();for(let i=0;i<100&&![...document.querySelectorAll('.chat-message')].some(m=>m.textContent.includes('Resource message'));i++)await wait(50);if(![...document.querySelectorAll('.chat-message')].some(m=>m.textContent.includes('Resource message')))throw new Error('Long chat did not render');return true;})()`);
      }else{
      await client.evaluate(`window.cloudCodeDesktop.saveChatHistory('12345678-abcd','main',{messages:Array.from({length:350},(_,index)=>({role:index%2?'assistant':'user',content:'Resource message '+index+' '+('sample '.repeat(100))})),usage:{}});location.reload();true`).catch(error => { if (!/Execution context was destroyed/.test(error.message)) throw error; });
      }
      if (process.argv.includes('--page-chat')) {
        await client.evaluate(`(async()=>{const button=[...document.querySelectorAll('button')].find(item=>item.textContent==='Load older messages');if(!button)throw new Error('Older history control missing');button.click();for(let i=0;i<100&&!document.querySelector('button')?.ownerDocument.body.textContent.includes('Return to latest messages');i++)await new Promise(resolve=>setTimeout(resolve,50));if(![...document.querySelectorAll('button')].some(item=>item.textContent==='Return to latest messages'))throw new Error('Older history page did not open');return true;})()`);
      }
      await delay(2500); await sample('chat');
      const state = await client.evaluate(`({ viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio}, managed:typeof window.cloudCodeDesktop.isWindowVisible==='function', saved:window.cloudCodeDesktop.loadChatHistory('12345678-abcd','main').messages.length, mounted:document.querySelectorAll('.chat-message').length, mcp:window.cloudCodeDesktop.mcpConnectors().map(item=>({status:item.status,toolCount:item.toolCount})) })`);
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ResourceWindow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); }'; $p = Get-Process -Id ${child.pid}; [ResourceWindow]::ShowWindow($p.MainWindowHandle, 0) | Out-Null`]);
      await sample('hidden');
      if (includeExpiry) {
        process.stdout.write(`${label} run ${iteration}: waiting for actual five-minute idle expiry\n`);
        await delay(305000); await sample('expiry');
      }
      if (includeExpiry) {
        const rows = JSON.parse((await readFile(path.join(output, `${iteration}-expiry.json`), 'utf8')).replace(/^\uFEFF/, ''));
        state.ownedNodeProcessesAfterIdle = rows.filter(row => row.Sample === 0 && row.Group === 'service' && row.Name.toLowerCase() === 'node.exe').length;
        if (state.managed && state.ownedNodeProcessesAfterIdle !== 0) throw new Error('Managed MCP fixture did not exit after five idle minutes');
      }
      await writeFile(path.join(output, `${iteration}-state.json`), JSON.stringify(state));
    } finally {
      client?.socket.close();
      await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
    }
  }
  const summary = {};
  for (const scenario of ['startup', 'idle', 'provider', 'terminal', 'chat', 'hidden', ...(includeExpiry ? ['expiry'] : [])]) {
    summary[scenario] = {};
    for (const group of ['app', 'service']) {
      const totals = [], cpu = [];
      for (let iteration = 1; iteration <= repetitions; iteration++) {
        const rows = JSON.parse((await readFile(path.join(output, `${iteration}-${scenario}.json`), 'utf8')).replace(/^\uFEFF/, ''));
        for (const sample of [0, 1, 2]) {
          const selected = rows.filter(row => row.Sample === sample && row.Group === group);
          totals.push(selected.reduce((sum, row) => sum + row.PrivateBytes, 0) / 1048576);
          if (sample) cpu.push(selected.reduce((sum, row) => sum + (row.CpuPercent || 0), 0));
        }
      }
      summary[scenario][`${group}MedianPrivateMiB`] = Math.round(totals.sort((a,b)=>a-b)[Math.floor(totals.length/2)] * 100) / 100;
      summary[scenario][`${group}MedianCpuPercent`] = Math.round(cpu.sort((a,b)=>a-b)[Math.floor(cpu.length/2)] * 1000) / 1000;
    }
  }
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  process.stdout.write(JSON.stringify(summary) + '\n');
} finally { awake?.kill(); fixture.close(); }
