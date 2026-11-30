import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const executable = path.resolve(process.argv[2] || path.join(project, 'src-tauri/target/debug/cloudcode-rust-preview.exe'));
const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-rust-native-'));
const report = path.join(root, 'health.json');
const workloads=process.env.CLOUDCODE_NATIVE_WORKLOAD_OUTPUT;
const lifecycle=process.env.CLOUDCODE_NATIVE_LIFECYCLE==='1';if(lifecycle&&!workloads)throw new Error('Lifecycle measurements require an output folder');
let mainHandle;
if(workloads)await mkdir(workloads,{recursive:true});
let liveImagePromise;
let generation = 0;
let memoryMeasurement;
const memoryOutput = process.env.CLOUDCODE_RUST_MEMORY_OUTPUT;
let benchmarkChild;
const requests = [];
async function visibility(show){
 const action=show?5:0;
 const script=`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NativeBenchWindow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n); }'; $taskHandle=${mainHandle?`[IntPtr]${mainHandle}`:`(Get-Process -Id ${benchmarkChild.pid}).MainWindowHandle`}; if($taskHandle -eq [IntPtr]::Zero){throw 'Benchmark window missing'}; [NativeBenchWindow]::ShowWindow($taskHandle,${action}) | Out-Null; $taskHandle.ToInt64()`;
 const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',v=>{output+=v;});const [code]=await once(child,'exit');if(code)throw new Error('Cannot change owned benchmark window visibility');mainHandle=Number(output.trim());if(!Number.isSafeInteger(mainHandle)||!mainHandle)throw new Error('Invalid benchmark handle');
}
async function rendererStats(stage){
 const port=process.env.CLOUDCODE_MEMORY_DEBUG_PORT;if(!port)return;
 const pages=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 const version=await(await fetch('http://127.0.0.1:'+port+'/json/version')).json();
 const browserSocket=new WebSocket(version.webSocketDebuggerUrl);await once(browserSocket,'open');browserSocket.send(JSON.stringify({id:1,method:'SystemInfo.getProcessInfo'}));const [info]=await once(browserSocket,'message');console.log(JSON.stringify({processDiagnostic:stage,...JSON.parse(info.data).result}));browserSocket.close();
 const page=pages.find(p=>p.type==='page'&&p.url.includes('index.rust.html')&&!p.url.includes('pet='));if(!page)throw new Error('Diagnostic renderer missing');
 const socket=new WebSocket(page.webSocketDebuggerUrl);await once(socket,'open');let id=0;
 const call=(method,params={})=>new Promise((resolve,reject)=>{const current=++id;const timer=setTimeout(()=>reject(new Error('Diagnostic timeout')),5000);const listener=e=>{const data=JSON.parse(e.data);if(data.id===current){clearTimeout(timer);socket.removeEventListener('message',listener);data.error?reject(new Error(data.error.message)):resolve(data.result);}};socket.addEventListener('message',listener);socket.send(JSON.stringify({id:current,method,params}));});
 try{if(process.env.CLOUDCODE_MEMORY_SCREENSHOT&&workloads){const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(path.join(workloads,stage+'.png'),Buffer.from(shot.data,'base64'));}if(process.env.CLOUDCODE_DIAGNOSTIC_PAINT_CONTAINMENT&&stage==='seed'){await call('Runtime.evaluate',{expression:`(()=>{const style=document.createElement('style');style.textContent=process.env.CLOUDCODE_DIAGNOSTIC_PAINT_CONTAINMENT==='rows'?'[aria-label="Conversation history"] [data-virtual-row]{contain:paint;content-visibility:auto;contain-intrinsic-size:auto 120px;}':'[aria-label="Conversation history"]{height:320px;contain:strict;isolation:isolate;}';document.head.append(style);return true;})()`,returnByValue:true});}const layers=[];socket.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.method==='LayerTree.layerTreeDidChange')layers.splice(0,layers.length,...(data.params.layers||[]));});await call('LayerTree.enable');await new Promise(resolve=>setTimeout(resolve,200));const viewport=await call('Runtime.evaluate',{expression:'({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})',returnByValue:true});const boxes=await call('Runtime.evaluate',{expression:`Array.from(document.querySelectorAll('[data-virtual-list],.xterm-screen,[aria-label="Conversation history"]')).map(e=>({tag:e.tagName,height:e.clientHeight,scrollHeight:e.scrollHeight,width:e.clientWidth,contain:getComputedStyle(e).contain,backdrop:getComputedStyle(e).backdropFilter}))`,returnByValue:true});console.log(JSON.stringify({layoutDiagnostic:stage,viewport:viewport.result?.value,boxes:boxes.result?.value,layers:layers.map(l=>({width:l.width,height:l.height,drawsContent:l.drawsContent})).sort((a,b)=>b.width*b.height-a.width*a.height).slice(0,8)}));const before=await call('Runtime.getHeapUsage');const dom=await call('Memory.getDOMCounters');await call('HeapProfiler.collectGarbage');const after=await call('Runtime.getHeapUsage');console.log(JSON.stringify({diagnostic:stage,before,after,dom}));}finally{socket.close();}
}

async function companionEvaluate(companion, expression) {
  const port = process.env.CLOUDCODE_MEMORY_DEBUG_PORT;
  if (!port) throw Error('Companion benchmark requires the diagnostic port');
  for (let attempt = 0; attempt < 100; attempt++) {
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    const page = pages.find(item => item.type === 'page' && item.url.includes('index.rust.html') && item.url.includes('pet=') === companion);
    if (page) {
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await once(socket, 'open');
      try {
        const response = once(socket, 'message', { signal: AbortSignal.timeout(15000) });
        socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        const [message] = await response;
        const result = JSON.parse(message.data);
        if (!result.error && !result.result?.exceptionDetails) return result.result.result.value;
        if (!/context was destroyed|Cannot find context/i.test(result.error?.message || '')) {
          throw Error('Companion benchmark expression failed: ' + JSON.stringify(result.error || result.result.exceptionDetails));
        }
      } finally {
        socket.close();
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('Benchmark WebView did not finish opening');
}

async function measureWorkload(stage, name = stage) {
  const measurement = spawn('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(project,'build/measure-private-memory.ps1'),'-Scenario',stage,'-Samples','3','-IntervalSeconds','2','-RootProcessId',String(benchmarkChild.pid),'-Executable',executable,'-OutputFile',path.join(workloads,name+'.json')], {shell:false,windowsHide:true,stdio:'ignore'});
  const [code] = await once(measurement, 'exit');
  if (code) throw Error('Workload measurement failed');
  console.log('Measured native ' + name);
}

async function measureCompanionChat() {
  await companionEvaluate(false, `(async () => {
    await window.__TAURI_INTERNALS__.invoke('companion_settings', {settings:{enabled:true,alwaysOnTop:true,character:'orange-cat',scale:0.8,position:null}});
  })()`);
  const evidence = await companionEvaluate(true, `(async () => {
    const until = async predicate => {
      for (let i=0;i<100;i++) {
        if (predicate()) return;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw Error('Companion content was not ready');
    };
    await until(() => window.cloudCodePet?.state().context?.messages?.length === 20 && document.querySelector('.cat-sticker'));
    window.cloudCodePet.expand(true);
    await until(() => document.querySelectorAll('.duck-message').length === 20 && document.querySelector('.duck-chat-history').textContent.includes('Long session message'));
    const images = [...document.querySelectorAll('.cat-sticker')];
    await document.querySelector('.cat-sticker.active').decode();
    return {messages:document.querySelectorAll('.duck-message').length,mountedImages:images.length,loadedImages:images.filter(image=>image.complete&&image.naturalWidth).map(image=>[image.naturalWidth,image.naturalHeight])};
  })()`);
  console.log(JSON.stringify({companion:evidence}));
  await measureWorkload('chat', 'chat-companion');
}

const server = createServer(async (request, response) => {
  if(request.url?.startsWith('/v1/benchmark/')){
    if(!workloads)throw new Error('Unexpected workload request');
    const [,stage,id]=request.url.match(/^\/v1\/benchmark\/(provider|terminal|chat|seed|startup|idle|hidden|expiry)(?:\/([a-f0-9-]{36}))?\/models$/)||[];
    if(!stage){response.statusCode=400;response.end();return;}
    if(stage==='seed'){
      if(!id)throw new Error('Missing fixture record');const file=path.join(root,'profile/runs',id+'.json');const record=JSON.parse(await readFile(file,'utf8'));record.messages=[record.messages[0],...Array.from({length:350},(_,index)=>({role:index%2?'assistant':'user',content:'Long session message '+index+' '+('sample '.repeat(100))}))];record.id=randomUUID();record.createdAt=Number(record.createdAt)+1;await writeFile(path.join(root,'profile/runs',record.id+'.json'),JSON.stringify(record));await rendererStats('seed');
    }else{
      await rendererStats(stage);
      if(stage==='hidden')await visibility(false);
      await new Promise(resolve=>setTimeout(resolve,2500));
      await measureWorkload(stage);
      if (stage === 'chat' && process.env.CLOUDCODE_BENCH_COMPANION === '1') await measureCompanionChat();
      if (stage === 'expiry') await visibility(true);
    }
    response.setHeader('Content-Type','application/json');response.end(JSON.stringify({data:[{id:'fixture'}]}));return;
  }
  if(memoryOutput&&!memoryMeasurement&&benchmarkChild){memoryMeasurement=new Promise((resolve,reject)=>{const measurement=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(project,'build/measure-private-memory.ps1'),'-Scenario','provider','-Samples','3','-IntervalSeconds','1','-RootProcessId',String(benchmarkChild.pid),'-Executable',executable,'-OutputFile',memoryOutput],{shell:false,windowsHide:true,stdio:'ignore'});measurement.once('error',reject);measurement.once('exit',code=>code===0?resolve():reject(new Error('Private-memory measurement failed')));});}
  if (request.url === '/v1/models') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'fixture' }, { id: 'fixture-alternate' }] })); return; }
  let input = ''; for await (const chunk of request) input += chunk;
  const payload = JSON.parse(input); requests.push(payload);
  if(process.env.CLOUDCODE_LIVE_IMAGE_BASE&&!liveImagePromise){
    const image=payload.messages?.flatMap(message=>Array.isArray(message.content)?message.content:[]).find(part=>part.type==='image_url');
    if(image){
      const base=new URL(process.env.CLOUDCODE_LIVE_IMAGE_BASE);if(!['http:','https:'].includes(base.protocol)||base.username||base.password)throw new Error('Invalid live image endpoint');
      const model=process.env.CLOUDCODE_LIVE_IMAGE_MODEL;if(!model)throw new Error('A catalog-verified vision model must be selected explicitly');
      liveImagePromise=(async()=>{const result=await fetch(base.href.replace(/\/$/,'')+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(120000),body:JSON.stringify({model,messages:[{role:'user',content:'Name the dominant color in the attached image. Answer with one English word.',images:[image.image_url.url.split(',')[1]]}],stream:false,think:false,keep_alive:'2m',options:{num_ctx:4096,num_predict:64}})});if(!result.ok)throw new Error('Live vision request failed with HTTP '+result.status);const text=await result.text();if(text.length>2097152)throw new Error('Live vision response exceeded its limit');const answer=JSON.parse(text).message?.content;if(typeof answer!=='string'||!/\bblack\b/i.test(answer))throw new Error('Live image color check did not match the synthetic fixture');console.log('Live native image payload interpreted correctly by the selected Ollama vision model');return {status:'passed',provider:'saved Ollama connection',model,nativeImagePayload:true,syntheticColorMatch:true};})();
      liveImagePromise.catch(()=>{});
    }
  }
  if(payload.model==='missing-fixture'){response.statusCode=404;response.end('Model unavailable');return;}
  const probe = payload.tools.some(tool => tool.function.name === 'cloudcode_probe');
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call-${generation}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const delta = probe ? call('cloudcode_probe', { value: 'ok' }) : ++generation === 1 ? call('read_file', { path: 'example.txt' }) : generation === 2 ? call('execute_command', { command: process.platform === 'win32' ? 'Write-Output native-runtime-fixture' : 'printf native-runtime-fixture' }) : { content: 'Native tools completed with actual execution results.' };
  if(process.env.CLOUDCODE_TEST_HEARTBEAT==='1'&&!probe&&generation===1)await new Promise(resolve=>setTimeout(resolve,11000));
  if(memoryOutput&&!probe&&generation===4)await new Promise(resolve=>setTimeout(resolve,8000));
  response.setHeader('Content-Type', 'text/event-stream');
  const body = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
  for (let i=0;i<body.length;i+=7) response.write(body.slice(i,i+7));
  response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
const diagnosticPort = process.env.CLOUDCODE_MEMORY_DEBUG_PORT;
// Adding a debugging port must retain the app's normal software rendering policy.
const webviewDiagnostics = diagnosticPort ? {
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--disable-gpu --remote-debugging-address=127.0.0.1 --remote-debugging-port=${diagnosticPort}`,
} : {};
const child = spawn(executable, [`--rust-health=${report}`, `--rust-provider-fixture=${endpoint}`,...(process.env.CLOUDCODE_TEST_HEARTBEAT==='1'?['--rust-test-heartbeat']:[]),...(workloads?['--rust-long-session']:[]),...(lifecycle?['--rust-lifecycle']:[])], { shell: false, windowsHide: true, stdio: 'ignore',env:{...process.env,...webviewDiagnostics} });
benchmarkChild=child;
const awake=lifecycle?spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NativeBenchAwake { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }'; [NativeBenchAwake]::SetThreadExecutionState([uint32]2147483649) | Out-Null; try { Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue } finally { [NativeBenchAwake]::SetThreadExecutionState([uint32]2147483648) | Out-Null }`],{windowsHide:true,shell:false,stdio:'ignore'}):null;

let startupError;
child.once('error', error => { startupError = error; });
try {
  const deadline = Date.now() + (lifecycle?480000:workloads?180000:60000);
  let result;
  while (Date.now() < deadline) {
    if (startupError) throw startupError;
    try { result = JSON.parse(await readFile(report, 'utf8')); break; } catch { /* Wait for the native WebView and bridge. */ }
    if (child.exitCode !== null) throw new Error(`Rust preview exited before health validation: ${child.exitCode}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(result?.ok, true, `Rust WebView/native IPC smoke test did not complete: ${result?.error || 'No report'} (generation ${generation})`);
  assert.equal(result.nativeExecution, true);
  assert.equal(result.nativeAutoroute, true);
  assert.equal(result.nativeMcpSettings, true);
  assert.equal(result.nativeCompanionWindow,!workloads);
  assert.ok(requests.some(request=>request.model==='missing-fixture'));
  assert.equal(result.canonicalIde, true);
  assert.ok(requests.some(request=>request.messages.some(message=>message.role==='system'&&typeof message.content==='string'&&message.content.includes('NATIVE_SKILL_FIXTURE'))),'Selected native skill did not reach model context');
  assert.equal(generation, workloads?3:4);
  assert.ok(requests.some(request => request.messages.some(message => message.role === 'tool' && message.content.includes('native-runtime-fixture'))));
  assert.ok(requests.some(request=>request.messages.some(message=>Array.isArray(message.content)&&message.content.some(part=>part.type==='image_url'&&part.image_url?.url?.startsWith('data:image/jpeg;base64,')))),'Provider never received the selected image');
  assert.equal(result.nativeBridge, true);
  assert.equal(result.frontendReady, true);
  if(memoryOutput){if(!memoryMeasurement)throw new Error('Memory fixture did not start');await memoryMeasurement;const samples=JSON.parse((await readFile(memoryOutput,'utf8')).replace(/^\uFEFF/,''));assert.equal(new Set(samples.map(row=>row.Sample)).size,3,'Missing comparable private-memory samples');}
  if(process.env.CLOUDCODE_LIVE_IMAGE_BASE){assert.ok(liveImagePromise,'No native image payload reached the fixture');const live=await liveImagePromise;await writeFile(path.join(project,'release/image-live-vision.json'),JSON.stringify(live,null,2));}
  console.log(JSON.stringify({ status: 'passed', ...result }));
} finally {
  awake?.kill();
  server.closeAllConnections(); server.close();
  if (child.exitCode === null && !startupError) {
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))]);
    if (child.exitCode === null) {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
      await once(killer, 'exit');
    }
  }
  const absolute = path.resolve(root);
  if (path.dirname(absolute) !== path.resolve(os.tmpdir()) || !path.basename(absolute).startsWith('cloudcode-rust-native-')) throw new Error('Unexpected native test directory.');
  await rm(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
