import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
const root=process.cwd(),out=path.join(root,'release/shell-memory-comparison');
await mkdir(out,{recursive:true});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function run(exe,args){const p=spawn(exe,args,{shell:false,windowsHide:true,stdio:'ignore'});const [code]=await once(p,'exit');if(code)throw new Error(`Measurement operation failed: ${code}`);}
const targets={electron:path.join(process.env.LOCALAPPDATA,'Programs/CloudCode Local/CloudCode Local.exe'),rust:path.join(root,'src-tauri/target/debug/cloudcode-rust-preview.exe')};
const summary={scope:'Isolated IDE with one empty local workspace: startup, idle and hidden only. Debug Rust versus installed Electron; not full performance parity.',runs:[]};
for(let iteration=1;iteration<=3;iteration++)for(const [name,exe] of Object.entries(targets)){
 const profile=await mkdtemp(path.join(os.tmpdir(),'cloudcode-shell-'));
 if(name==='electron'){
  const fixture=path.join(profile,'fixture');await mkdir(fixture);
  await writeFile(path.join(profile,'workspace-storage.json'),JSON.stringify({'cloudcode-workspaces-v1':JSON.stringify([{id:'12345678-abcd',name:'fixture',kind:'local',host:'',path:fixture}])}));
 }
 const p=spawn(exe,[name==='rust'?`--rust-benchmark-profile=${profile}`:`--user-data-dir=${profile}`],{shell:false,windowsHide:true,stdio:'ignore'});
 let failed; p.once('error',e=>{failed=e;});
 try{
  await delay(5000);if(failed||p.exitCode!==null)throw failed||new Error('App exited before sampling');
  for(const scenario of ['startup','idle','hidden']){
   if(scenario==='idle')await delay(10000);
   if(scenario==='hidden')await run('powershell.exe',['-NoProfile','-Command',`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ShellWindow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n); }'; $p=Get-Process -Id ${p.pid}; [ShellWindow]::ShowWindow($p.MainWindowHandle,0) | Out-Null`]);
   const file=path.join(out,`${name}-${iteration}-${scenario}.json`);
   await run('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(root,'build/measure-private-memory.ps1'),'-Scenario',scenario==='idle'?'idle':scenario,'-Samples','3','-IntervalSeconds','2','-RootProcessId',String(p.pid),'-Executable',exe,'-OutputFile',file]);
   const rows=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
   if(!Array.isArray(rows)||new Set(rows.map(r=>r.Sample)).size!==3)throw new Error('Incomplete samples');
   const values=[0,1,2].map(sample=>Object.fromEntries(['app','service'].map(group=>[group,rows.filter(r=>r.Sample===sample&&r.Group===group).reduce((s,r)=>s+r.PrivateBytes,0)/1048576])));
   summary.runs.push({name,iteration,scenario,privateMiB:values});
   console.log(`${name} run ${iteration}: ${scenario} complete`);
  }
 }finally{await run('taskkill.exe',['/PID',String(p.pid),'/T','/F']).catch(()=>{});}
}
await writeFile(path.join(out,'summary.json'),JSON.stringify(summary,null,2));
console.log('Comparable shell measurements saved. Provider, long terminal/chat and active-service expiry remain separate required checks.');
