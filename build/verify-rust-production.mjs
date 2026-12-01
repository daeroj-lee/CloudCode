import {spawn} from 'node:child_process';
import {createWriteStream,createReadStream} from 'node:fs';
import {readFile,writeFile,mkdir,readdir,rename} from 'node:fs/promises';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateRustRelease} from './rust-release-gate.mjs';
const project=path.dirname(path.dirname(fileURLToPath(import.meta.url)));process.chdir(project);await mkdir('release',{recursive:true});
const python=process.env.CLOUDCODE_TEST_PYTHON || 'python.exe';
const installed=path.join(process.env.LOCALAPPDATA,'Programs/CloudCode Local/CloudCode Local.exe');
const candidate=path.join(project,'src-tauri/target/release/cloudcode-rust-preview.exe');
const hash=async file=>{const digest=createHash('sha256');for await(const part of createReadStream(file))digest.update(part);return digest.digest('hex');};
const json=async file=>{const text=await readFile(file,'utf8');return JSON.parse(text.charCodeAt(0)===0xfeff?text.slice(1):text);};
const pnpm=script=>[process.env.ComSpec||'cmd.exe',['/d','/s','/c','pnpm.cmd',...script.trim().split(' ').filter(Boolean)]];
const baseEnv={...process.env};for(const name of ['CLOUDCODE_NATIVE_WORKLOAD_OUTPUT','CLOUDCODE_NATIVE_LIFECYCLE','CLOUDCODE_MEMORY_DEBUG_PORT','CLOUDCODE_BENCH_COMPANION','CLOUDCODE_MEMORY_SCREENSHOT','CLOUDCODE_DIAGNOSTIC_PAINT_CONTAINMENT','CLOUDCODE_LIVE_IMAGE_BASE','CLOUDCODE_RUST_MEMORY_OUTPUT','CLOUDCODE_TEST_MODEL','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','ELECTRON_RUN_AS_NODE'])delete baseEnv[name];
const evidence=[];const checks={};let child;const startedAt=new Date().toISOString();
async function run(name,exe,args,extra={}){console.log('Production check: '+name);const log='release/production-'+name+'.log';const output=createWriteStream(log);const start=Date.now();child=spawn(exe,args,{cwd:project,env:{...baseEnv,...extra},windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});child.stdout.pipe(output,{end:false});child.stderr.pipe(output,{end:false});const [code]=await once(child,'close');output.end();await once(output,'finish');child=null;evidence.push({name,log,exitCode:code,durationMs:Date.now()-start,logSha256:await hash(log)});if(code)throw Error(name+' failed; see '+log);}
async function task(name,script,extra={}){const [exe,args]=pnpm(script);await run(name,exe,args,extra);}
const median=values=>{values.sort((a,b)=>a-b);return values[Math.floor(values.length/2)];};
const stages = ['startup','idle','provider','terminal','chat','hidden','expiry'];
async function readNativeBaseline() {
  const baseline = {};
  for (const stage of stages) {
    const memory = {app: [], service: []};
    const cpu = [];
    for (let iteration = 1; iteration <= 3; iteration++) {
      const rows = await json('release/production-installed-performance/run'+iteration+'/'+stage+'.json');
      for (const sample of [0,1,2]) {
        const processes = rows.filter(row => row.Sample === sample);
        if (!processes.some(row => row.Group === 'app')) throw Error('Missing installed Rust baseline sample');
        for (const group of ['app','service']) {
          memory[group].push(processes.filter(row => row.Group === group).reduce((sum,row) => sum+row.PrivateBytes,0)/1048576);
        }
        if (sample) cpu.push(processes.filter(row => row.Group === 'app').reduce((sum,row) => sum+(row.CpuPercent||0),0));
      }
    }
    baseline[stage] = {appMedianPrivateMiB:median(memory.app),serviceMedianPrivateMiB:median(memory.service),appMedianCpuPercent:median(cpu)};
  }
  return baseline;
}
async function performance(){const baseline=await readNativeBaseline();const scenarios={};for(const stage of stages){const app=[],service=[],cpu=[];for(let run=1;run<=3;run++){const rows=await json('release/production-native-performance/run'+run+'/'+stage+'.json');if(![0,1,2].every(sample=>rows.some(r=>r.Group==='app'&&r.Sample===sample)))throw Error('Incomplete native memory samples');for(const sample of [0,1,2]){for(const [group,target] of [['app',app],['service',service]])target.push(rows.filter(r=>r.Group===group&&r.Sample===sample).reduce((n,r)=>n+r.PrivateBytes,0)/1048576);if(sample)cpu.push(rows.filter(r=>r.Group==='app'&&r.Sample===sample).reduce((n,r)=>n+(r.CpuPercent||0),0));}}const native=median(app),before=baseline[stage].appMedianPrivateMiB,nativeCpu=median(cpu);scenarios[stage]={nativeAppPrivateMiB:Math.round(native*100)/100,installedAppPrivateMiB:before,nativeOwnedChildPrivateMiB:Math.round(median(service)*100)/100,installedOwnedChildPrivateMiB:baseline[stage].serviceMedianPrivateMiB,nativeMedianCpuPercent:nativeCpu,changePercent:Math.round((native/before-1)*1000)/10};if(native>before*1.05)throw Error(stage+' private-memory regression exceeds the declared 5% noise allowance');if(nativeCpu>baseline[stage].appMedianCpuPercent+1)throw Error(stage+' CPU regression exceeds one system percentage point');}
const idle=await readFile('release/production-real-idle-expiry.log','utf8');const elapsed=idle.match(/Actual idle expiry ([0-9]+) seconds/);if(!elapsed||Number(elapsed[1])<299||Number(elapsed[1])>345)throw Error('Actual idle interval was not verified');if(!idle.includes('owned child stopped, external process preserved')||!idle.includes('test result: ok. 1 passed'))throw Error('Actual five-minute idle-expiry evidence is missing');const result={status:'passed',createdAt:new Date().toISOString(),scope:'Three matched visible-session runs per app; private bytes primary; source app and child totals separate',scenarios,realServiceIdleExpiry:elapsed[1]+' seconds; owned MCP stopped; unrelated process preserved',thresholds:{privateMemoryNoiseAllowancePercent:5,cpuAllowanceSystemPercentagePoints:1},limitations:['No physical second monitor; geometry/DPI and click-through covered by fixtures and available single-monitor checks.','Snapshots are not peak memory, latency or frame-rate measurements.']};await writeFile('release/native-production-performance.json',JSON.stringify(result,null,2));return result;}
async function sourceHashes(){const files=['rust-migration.json','package.json','pnpm-lock.yaml','src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','src-tauri/tauri.conf.json'];async function scan(folder){for(const entry of await readdir(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);if(entry.isDirectory())await scan(file);else if(entry.isFile())files.push(file.split(path.sep).join('/'));}}for(const folder of ['src','agents','src-tauri/src','src-tauri/core/src','src-tauri/capabilities','src-tauri/permissions','src-tauri/resources'])await scan(folder);for(const entry of await readdir('build',{withFileTypes:true}))if(entry.isFile()&&['mjs','cjs','py','ps1','tsx','jsx'].includes(entry.name.split('.').at(-1)))files.push('build/'+entry.name);files.push('src-tauri/target/release/cloudcode-rust-preview.exe');const result={};for(const file of files)result[file.split(path.sep).join('/')]=await hash(file);return result;}
const preservationBaseline = 'release/native-preservation-baseline-'+randomUUID()+'.json';
try{
 await run('preservation-baseline',process.execPath,['build/check-native-preservation.mjs',preservationBaseline,'--capture']);
 await task('application','verify');checks['application-verification']='passed';
 await task('rust','rust:verify');checks['rust-verification']='passed';checks.rollback='passed';
 await run('migration-fixtures',python,['-m','unittest','discover','-s','build','-p','test_*.py']);
 await run('live-ssh-editor',python,['build/live-remote-ide-ssh.py']);
 await task('live-web','rust:test live_public_web_read_and_search -- --ignored --nocapture');
 for (let attempt = 1; attempt <= 3; attempt++) {
   const name = attempt === 1 ? 'live-autoroute' : 'live-autoroute-retry-' + attempt;
   try {
     await task(name, 'rust:test live_native_autoroute_fallback_and_tool_turn -- --ignored --nocapture');
     checks['live-provider'] = 'passed';
     break;
   } catch (error) {
     const log = await readFile('release/production-' + name + '.log', 'utf8');
     if (attempt === 3 || !log.includes('Imported Groq: request failed or timed out')) throw error;
     await new Promise(resolve => setTimeout(resolve, 3000 * attempt));
   }
 }
 await task('release-build','rust:build');const expected=await sourceHashes();const installedBefore=await hash(installed);
 await run('packaged-startup',process.execPath,['build/smoke-rust-packaged.mjs']);checks['packaged-startup']='passed';
 await run('reconciled-data',process.execPath,['build/check-native-data.mjs',candidate]);
 await run('preservation',process.execPath,['build/check-native-preservation.mjs',preservationBaseline]);checks['data-preservation']='passed';
 async function benchmark(group, executable, iteration) {
   const name = (group === 'installed' ? 'baseline' : 'native') + '-performance-' + iteration;
   const args = ['build/smoke-rust-native.mjs', executable];
   const env = {
     CLOUDCODE_NATIVE_WORKLOAD_OUTPUT: path.join(project, 'release/production-' + group + '-performance/run' + iteration),
     CLOUDCODE_NATIVE_LIFECYCLE: '1',
   };
   try {
     await run(name, process.execPath, args, env);
   } catch (error) {
     const log = await readFile('release/production-' + name + '.log', 'utf8');
     const runTime = evidence.at(-1)?.durationMs ?? 0;
     const interrupted = runTime > 510000 && log.includes('Measured native hidden')
       && !log.includes('Measured native expiry') && log.includes('No report (generation');
     const unstableBaseline = group === 'installed' && log.includes('Error: No visible history row');
     if (!interrupted && !unstableBaseline) throw error;
     await run(name + '-retry', process.execPath, args, env);
   }
 }
 for (let iteration = 1; iteration <= 3; iteration++) await benchmark('installed', installed, iteration);
 for (let iteration = 1; iteration <= 3; iteration++) await benchmark('native', candidate, iteration);
 await task('real-idle-expiry','rust:test real_five_minute_idle_shutdown_preserves_external_process -- --ignored --nocapture');
 const measured=await performance();checks.performance='passed';
 if(await hash(installed)!==installedBefore)throw Error('Installed app changed during qualification');
 await run('final-preservation',process.execPath,['build/check-native-preservation.mjs',preservationBaseline]);
 const actual=await sourceHashes();for(const [file,value] of Object.entries(expected))if(actual[file]!==value)throw Error('Qualification source or artifact changed: '+file);
 const manifest=await json('rust-migration.json');const report={scope:'rust-production',status:'passed',createdAt:new Date().toISOString(),startedAt,version:(await json('package.json')).version,checks,fileHashes:actual,evidence,performanceReport:'release/native-production-performance.json',dataReport:'release/native-data-verification.json',preservationReport:'release/native-preservation-verification.json',installationTriggered:false,limitations:measured.limitations,accountDependentChecks:'No saved Git profiles were present in the available source/native profile. Named-profile isolation is fixture-tested; private company permissions and live publishing were not tested or changed.'};validateRustRelease(manifest,report,actual);const temp='release/rust-production-'+randomUUID()+'.json';await writeFile(temp,JSON.stringify(report,null,2));await rename(temp,'release/rust-production-verification.json');console.log('All seven current-artifact production checks passed. Installation has not been triggered.');
}catch(error){await writeFile('release/rust-production-failure.json',JSON.stringify({scope:'rust-production',status:'failed',createdAt:new Date().toISOString(),startedAt,completedChecks:checks,evidence,error:String(error),installationTriggered:false},null,2));console.error(String(error));process.exitCode=1;}
