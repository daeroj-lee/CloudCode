const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const {mkdtempSync,writeFileSync}=require('node:fs');
const os=require('node:os'),path=require('node:path');
const root=mkdtempSync(path.join(os.tmpdir(),'cloudcode-source-ui-'));app.setPath('userData',path.join(root,'profile'));
let reject=true,staged=false,commits=0,ssh=false;const operations=new Set(),calls=[];
ipcMain.handle('rust-ui:command',async(_e,command,args={})=>{
 if(command==='repository_rebase_list')return [];
 if(command==='terminal_list')return [{id:'ssh-session',target:{kind:'ssh',alias:'mini',root:'/project'},exited:false}];
 if(command==='repository_clone_cancel')return;
 assert.equal(command,'repository_source');assert.equal(args.workspaceId,'source-workspace');assert.ok(args.operationId);assert.ok(!operations.has(args.operationId),'Operation IDs must be unique');operations.add(args.operationId);
 if(ssh)assert.equal(args.sessionId,'ssh-session');else assert.equal(args.sessionId,null);
 const r=args.request;calls.push(r);
 if(r.action==='status')return {output:'Status refreshed',files:[{path:'file.txt',index:staged?'M':' ',worktree:staged?' ':'M'}],branch:'main',head:'abcdef',connection:{name:'Work',host:'github.com',account:'work-user'},identity:{name:'Fixture',email:'fixture@example.invalid'}};
 if(r.action==='worktrees')return {output:'One task',worktrees:[{id:'task',branch:'cloudcode/task-one',path:'/worktree',state:'prepared'}]};
 if(r.action==='branches')return {output:'main\nfeature'};if(r.action==='stash_list')return {output:''};
 if(r.action==='stage'){if(reject)throw Error('Approval rejected. Files preserved.');staged=true;return {output:'Staged'};}
 if(r.action==='commit'){commits++;assert.equal(r.message,'Verified fix');return {output:'Committed'};}
 if(r.action==='diff')return r.lineStart===1?{output:'first page',snapshot:'snapshot',nextLine:201,lineStart:1}:{output:'second page',snapshot:'snapshot',lineStart:201};
 if(r.action==='worktree_resume')return {output:'Verified',workspace:{id:'task-workspace',root:'/worktree',name:'Task'}};
 if(r.action==='worktree_cleanup')return {output:'Removed clean folder; branch retained',removedWorkspaceId:'task-workspace'};
 throw Error('Unexpected action '+r.action);
});
const timer=setTimeout(()=>{console.error('Source Control UI timed out');app.exit(1);},60000);
app.whenReady().then(async()=>{let window;try{
 const {build}=await import('vite');await build({configFile:false,esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':JSON.stringify('production')},build:{outDir:root,emptyOutDir:false,lib:{entry:path.resolve(__dirname,'native-source-fixture.tsx'),formats:['iife'],name:'SourceFixture',fileName:()=> 'fixture.js'},minify:false}});
 writeFileSync(path.join(root,'index.html'),'<html><body><div id="root"></div><script src="fixture.js"></script></body></html>');
 window=new BrowserWindow({show:false,webPreferences:{preload:path.join(__dirname,'rust-ui-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});window.webContents.setBackgroundThrottling(false);await window.loadFile(path.join(root,'index.html'));
 const helper=`const wait=async fn=>{for(let i=0;i<250;i++){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw Error('Missing UI '+fn);};const button=t=>[...document.querySelectorAll('button')].find(b=>b.textContent===t);const edit=(e,v)=>{Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}));};`;
 await window.webContents.executeJavaScript(`(async()=>{${helper}await wait(()=>document.body.textContent.includes('Work')&&document.body.textContent.includes('work-user'));edit(document.querySelector('[aria-label="Commit message"]'),'Verified fix');button('Stage').click();await wait(()=>document.body.textContent.includes('Approval rejected'));if(document.querySelector('textarea').value!=='Verified fix')throw Error('Rejected operation lost draft');})()`);
 reject=false;
 await window.webContents.executeJavaScript(`(async()=>{${helper}button('Stage').click();await wait(()=>button('Unstage'));button('Review commit').click();await wait(()=>document.body.textContent.includes('Committed'));await wait(()=>!button('Review commit').disabled);document.querySelector('button.font-mono').click();await wait(()=>button('Next diff page'));button('Next diff page').click();await wait(()=>document.body.textContent.includes('second page'));button('Verify and reopen').click();await wait(()=>document.body.dataset.openedWorkspace==='task-workspace');button('Review cleanup').click();await wait(()=>document.body.dataset.removedWorkspace==='task-workspace');})()`);
 assert.equal(commits,1);assert.ok(calls.some(c=>c.action==='diff'&&c.snapshot==='snapshot'&&c.lineStart===201));
 ssh=true;await window.loadFile(path.join(root,'index.html'),{query:{ssh:'1'}});
 await window.webContents.executeJavaScript(`(async()=>{${helper}await wait(()=>document.body.textContent.includes('Work')&&document.body.textContent.includes('work-user'));if(!document.body.textContent.includes('tokens stay on this device'))throw Error('Missing SSH credential disclosure');})()`);
 console.log('Native Source Control UI passed: profile display, unique requests, approval rejection, draft retention, staging, commit, diff paging, worktree reopen/cleanup, SSH session routing.');
 window.destroy();clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);if(window&&!window.isDestroyed())window.destroy();clearTimeout(timer);app.exit(1);}});
