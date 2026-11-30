import {readFile,mkdir,copyFile,writeFile,rename} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateRustRelease} from './rust-release-gate.mjs';
const project=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestBytes=await readFile(path.join(project,'rust-migration.json'));
const manifest=JSON.parse(manifestBytes);
if(!manifest.productionReady||manifest.pending.length) validateRustRelease(manifest,null,{});
const report=JSON.parse(await readFile(path.join(project,'release/rust-production-verification.json'),'utf8'));
const actual={};
for(const file of Object.keys(report.fileHashes||{})){
  if(file.startsWith('/')||file.includes('\\')||file.split('/').some(p=>p==='..'||p.includes(':'))) throw new Error('Unsafe verification path.');
  actual[file]=createHash('sha256').update(await readFile(path.join(project,file))).digest('hex');
}
validateRustRelease(manifest,report,actual);
if(!process.env.APPDATA) throw new Error('Windows application data directory is unavailable.');
const destination=path.join(process.env.APPDATA,'org.cloudcode.rust.preview','profile-v1','native-updates');
await mkdir(destination,{recursive:true});
const staged=path.join(destination,`candidate-${randomUUID()}.exe`);
await copyFile(path.join(project,'src-tauri/target/release/cloudcode-rust-preview.exe'),staged);
const candidateSha256=createHash('sha256').update(await readFile(staged)).digest('hex');
if(candidateSha256!==actual['src-tauri/target/release/cloudcode-rust-preview.exe']) throw new Error('Candidate changed during staging.');
await rename(staged,path.join(destination,'candidate.exe'));
const proof={scope:'rust-production',status:'passed',verifiedUnixSeconds:Math.floor(Date.parse(report.createdAt)/1000),candidateSha256,migrationSha256:createHash('sha256').update(manifestBytes).digest('hex'),checks:report.checks};
const temporary=path.join(destination,`verified-${randomUUID()}.json`);
await writeFile(temporary,JSON.stringify(proof,null,2),{flag:'wx'});
await rename(temporary,path.join(destination,'verified.json'));
console.log('Verified native candidate staged. Installation remains user-triggered.');
