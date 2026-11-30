import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const root=new URL('../',import.meta.url);
test('every registered native command has an explicit build manifest entry and main-window permission',()=>{
 const main=readFileSync(new URL('src-tauri/src/main.rs',root),'utf8');
 const build=readFileSync(new URL('src-tauri/build.rs',root),'utf8');
 const capability=JSON.parse(readFileSync(new URL('src-tauri/capabilities/main.json',root),'utf8'));
 const registered=main.match(/generate_handler!\[([^\]]+)\]/)?.[1].split(',').map(s=>s.trim()).filter(Boolean);
 assert.ok(registered?.length>60);assert.deepEqual(capability.windows,['main']);
 for(const command of registered){assert.ok(build.includes(`"${command}"`),`Missing command manifest: ${command}`);assert.ok(capability.permissions.includes('allow-'+command.replaceAll('_','-')),`Missing main-window permission: ${command}`);}
});

test('native companion window has no file, provider, terminal, forge or approval permissions',()=>{
 const capability=JSON.parse(readFileSync(new URL('src-tauri/capabilities/companion.json',root),'utf8'));
 assert.deepEqual(capability.windows,['companion']);
 assert.deepEqual(capability.permissions.filter(value=>value.startsWith('allow-')).sort(),['allow-companion-action','allow-companion-state','allow-companion-submit','allow-companion-subscribe']);
});
