import {mkdtemp,readFile,writeFile,readdir,lstat,mkdir,copyFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
const source=path.join(process.env.APPDATA,'org.cloudcode.rust.preview/profile-v1');
const executable=path.resolve(process.argv[2]||'src-tauri/target/release/cloudcode-rust-preview.exe');
const root=await mkdtemp(path.join(os.tmpdir(),'cloudcode-data-check-'));let files=0,bytes=0;
const hashes=new Map();
function isAntigravityPresenceLock(relativePath) {
  const [cli, connection, profile, gemini, antigravity, presence, name, ...rest] = relativePath.split(path.sep);
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  return rest.length === 0 && cli === 'cli' && uuid.test(connection ?? '')
    && profile === 'profile' && gemini === '.gemini' && antigravity === 'antigravity-cli'
    && presence === 'presence' && name?.endsWith('.lock') && uuid.test(name.slice(0, -5));
}
async function copy(from,to){const stat=await lstat(from);if(stat.isSymbolicLink())throw Error('Linked profile data rejected');if(stat.isDirectory()){await mkdir(to,{recursive:true});for(const name of await readdir(from)){if(from===source&&name==='native-updates')continue;await copy(path.join(from,name),path.join(to,name));}}else{if(stat.isFile()&&isAntigravityPresenceLock(path.relative(source,from)))return;if(++files>20000||(bytes+=stat.size)>1073741824)throw Error('Profile copy exceeds its limit');hashes.set(from,createHash('sha256').update(await readFile(from)).digest('hex'));await copyFile(from,to);}}
try{await copy(source,path.join(root,'profile'));const report=path.join(root,'validation.json');const child=spawn(executable,['--rust-data-check='+report],{stdio:'ignore',windowsHide:true,shell:false});const timer=setTimeout(()=>child.kill(),60000);const [code]=await once(child,'exit');clearTimeout(timer);const result=JSON.parse(await readFile(report,'utf8'));if(code||!result.ok)throw Error('Native data validation failed: '+String(result.error||'unknown error'));for(const [file,expected] of hashes)if(createHash('sha256').update(await readFile(file)).digest('hex')!==expected)throw Error('Original profile changed during isolated validation');await mkdir('release',{recursive:true});await writeFile('release/native-data-verification.json',JSON.stringify({createdAt:new Date().toISOString(),scope:'isolated copy of reconciled user data',...result,sourceFilesUnchanged:true,profileFileCount:files},null,2));console.log(JSON.stringify(result));}finally{if(!root.startsWith(os.tmpdir()+path.sep)||!path.basename(root).startsWith('cloudcode-data-check-'))throw Error('Unexpected cleanup path');await rm(root,{recursive:true,force:true});}
