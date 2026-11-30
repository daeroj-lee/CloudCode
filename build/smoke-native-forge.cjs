const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const {mkdtempSync,writeFileSync}=require('node:fs');
const os=require('node:os'),path=require('node:path');
const root=mkdtempSync(path.join(os.tmpdir(),'cloudcode-forge-ui-'));
app.setPath('userData',path.join(root,'profile'));
const profiles=[{id:'personal',name:'Personal',provider:'github',host:'github.com',account:'personal-user'},{id:'work',name:'Work',provider:'github',host:'github.com',account:'work-user'}];
let reject=true,publishes=0,auth=null,opened=0,cloneReject=true,clones=0,sshClones=0;const reads=[];let issueForms=0;
ipcMain.handle('rust-ui:command',async(_e,command,args={})=>{
 if(command==='issue_task_list'||command==='runtime_providers')return [];
 if(command==='terminal_list')return [{id:'ssh-session',target:{kind:'ssh',alias:'mini',root:'/project'},exited:false}];
 if(command==='repository_clone_ssh'){assert.equal(args.workspaceId,'fixture-workspace');assert.equal(args.sessionId,'ssh-session');assert.equal(args.connectionId,'work');assert.equal(args.input.repository,'Work/Services');sshClones++;return {id:'remote-workspace',name:'Services',root:'C:/metadata/remote'};}
 if(command==='repository_clone'){assert.equal(args.connectionId,'work');assert.equal(args.input.repository,'Work/Services');assert.equal(args.input.branch,'main');clones++;if(cloneReject)throw Error('Clone rejected. Existing folders preserved.');return {id:'cloned-workspace',name:'Services',root:'C:/Fixture/Services'};}
 if(command==='repository_clone_cancel')return;
 if(command==='forge_connections')return profiles;
 if(command==='forge_auth_start'){assert.equal(args.connection.id,'work');auth={sessionId:'fixture',profileId:'work',name:'Work',state:'waiting',code:'ABCD-1234',url:'https://github.com/login/device',message:'Approve this account in your browser.'};return auth;}
 if(command==='forge_auth_state')return auth;
 if(command==='forge_auth_open'){assert.equal(args.sessionId,'fixture');opened++;return;}
 if(command==='forge_auth_cancel'){auth={...auth,state:'cancelled',code:'',url:'',message:'Sign-in cancelled. Previous credentials preserved.'};return;}
 if(command==='forge_create_request'){assert.equal(args.connectionId,'work');assert.equal(args.input.draft,true);publishes++;if(reject)throw Error('Publishing rejected. Your draft was preserved.');return {number:9,name:args.input.title,body:args.input.body,state:'open',draft:true};}
 if(command==='forge_open_new_issue'){assert.deepEqual(args,{connectionId:'work',repository:'Work/Services'});issueForms++;return;}
 if(command==='forge_read'){
  reads.push(args);assert.ok(['personal','work'].includes(args.connectionId));
  if(args.kind==='repositories'){if(args.connectionId==='personal')await new Promise(r=>setTimeout(r,250));return {items:[{name:args.connectionId==='work'?'Work/Services':'person/demo',defaultBranch:'main',private:true}],page:1,hasMore:false};}
  if(['issues','closed_issues','pulls','merged_pulls'].includes(args.kind)){assert.equal(args.connectionId,'work');assert.equal(args.repository,'Work/Services');return {items:[{number:1,name:['issues','closed_issues'].includes(args.kind)?'Fix issue':'Existing request',body:'detail',state:'open'}],page:1,hasMore:false};}
  if(args.kind==='comments'||args.kind==='pull_comments')return {items:[{number:5,name:'Reviewer',body:'Check this comment'}],page:1,hasMore:false};
  return {number:1,name:'Fix issue',body:'Untrusted description <script>bad()</script>',state:'open'};
 }
 throw Error('Unexpected native command '+command);
});
const timer=setTimeout(()=>{console.error('Native forge UI test timed out');app.exit(1);},60000);
app.whenReady().then(async()=>{
 let window;
 try{
  const {build}=await import('vite');
  await build({configFile:false,esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':JSON.stringify('production')},build:{outDir:root,emptyOutDir:false,lib:{entry:path.resolve(__dirname,'native-forge-fixture.tsx'),formats:['iife'],name:'ForgeFixture',fileName:()=> 'fixture.js'},minify:false}});
  writeFileSync(path.join(root,'index.html'),'<html><body><div id="root"></div><script src="fixture.js"></script></body></html>');
  window=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{preload:path.join(__dirname,'rust-ui-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});
  window.webContents.setBackgroundThrottling(false);
  await window.loadFile(path.join(root,'index.html'));
  const helpers=`const wait=async fn=>{for(let i=0;i<200;i++){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw Error('Missing UI '+fn);};const button=t=>[...document.querySelectorAll('button')].find(b=>(b.getAttribute('aria-label')===t||b.textContent===t));const edit=(e,v)=>{Object.getOwnPropertyDescriptor(e instanceof HTMLSelectElement?HTMLSelectElement.prototype:e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event(e instanceof HTMLSelectElement?'change':'input',{bubbles:true}));};`;
  await window.webContents.executeJavaScript(`(async()=>{${helpers}
   const timeline=await wait(()=>document.querySelector('[aria-label="Saved activity fixture"] details'));if(timeline.open||!timeline.textContent.includes('Worked for 2m 0s'))throw Error('Saved timeline must start collapsed');timeline.querySelector('summary').click();await wait(()=>timeline.querySelector('.ai-step'));if(timeline.querySelector('img')||!timeline.textContent.includes('<img src=x'))throw Error('Activity titles were not escaped');timeline.querySelector('summary').click();
   await wait(()=>document.querySelector('[aria-label="Repository connection profile"]')?.value==='personal');
   edit(document.querySelector('select'),'work');await new Promise(r=>setTimeout(r,350));if(document.body.textContent.includes('person/demo'))throw Error('Stale personal results leaked into company profile');
   await wait(()=>document.body.textContent.includes('Work/Services'));
   edit(document.querySelector('[aria-label="Search loaded repositories"]'),'Services');button('Issues').click();(await wait(()=>button('New issue')&&!button('New issue').disabled&&button('New issue'))).click();
   const status=()=>document.querySelector('[aria-label="Item status"]');
   const issueSearch=()=>document.querySelector('[aria-label="Search loaded issues"]');
   edit(status(),'history');await wait(()=>button('#1 Fix issue'));
   edit(issueSearch(),'#1');button('Pull Requests').click();await wait(()=>button('#1 Existing request'));
   if(status().value!=='open')throw Error('Issue status leaked into pull requests');
   const pullSearch=()=>document.querySelector('[aria-label="Search loaded requests"]');
   edit(pullSearch(),'Existing');edit(status(),'history');await wait(()=>button('#1 Existing request'));
   button('Issues').click();await wait(()=>button('#1 Fix issue'));
   if(issueSearch().value!=='#1'||status().value!=='history')throw Error('Issue search or status was lost');
   button('Pull Requests').click();await wait(()=>button('#1 Existing request'));
   if(pullSearch().value!=='Existing'||status().value!=='history')throw Error('Request search or status was lost');
   button('Issues').click();(await wait(()=>button('#1 Fix issue'))).click();await wait(()=>document.body.textContent.includes('Untrusted description'));
   if(document.querySelector('script:not([src])'))throw Error('Issue description executed markup');
   (await wait(()=>button('Back to issues'))).click();await wait(()=>button('#1 Fix issue'));if(issueSearch().value!=='#1'||status().value!=='history')throw Error('Back to issues lost filter');(await wait(()=>button('Back to repositories'))).click();await wait(()=>document.querySelector('[aria-label="Search loaded repositories"]'));if(document.querySelector('input').value!=='Services')throw Error('Search was lost');
   button('Pull Requests').click();(await wait(()=>button('New pull request'))).click();await wait(()=>document.querySelector('[aria-label="Request title"]'));edit(document.querySelector('[aria-label="Request title"]'),'Reviewed fix');edit(document.querySelector('[aria-label="Request source"]'),'fix/issue-1');edit(document.querySelector('[aria-label="Request target"]'),'main');edit(document.querySelector('textarea'),'Actual test results');
   (await wait(()=>button('Review and publish')&&!button('Review and publish').disabled&&button('Review and publish'))).click();await wait(()=>document.body.textContent.includes('Publishing rejected'));if(document.querySelector('[aria-label="Request title"]').value!=='Reviewed fix')throw Error('Rejected approval lost draft');
  })()`);
  reject=false;
  await window.webContents.executeJavaScript(`(async()=>{${helpers}button('Review and publish').click();await wait(()=>document.body.textContent.includes('#9 Reviewed fix'));})()`);
  assert.equal(issueForms,1);assert.equal(publishes,2);assert.ok(reads.some(r=>r.kind==='issue'));
  await window.webContents.executeJavaScript(`(async()=>{${helpers}(await wait(()=>button('Back to pull requests'))).click();await wait(()=>button('Back to repositories'));(await wait(()=>button('Back to repositories'))).click();await wait(()=>button('Clone and edit'));button('Clone and edit').click();await wait(()=>document.querySelector('[aria-label="Clone native repository"]'));button('Choose destination and clone').click();await wait(()=>document.body.textContent.includes('Clone rejected'));if(document.querySelector('[aria-label="Clone folder"]').value!=='Services')throw Error('Rejected clone lost folder draft');})()`);
  cloneReject=false;
  await window.webContents.executeJavaScript(`(async()=>{${helpers}button('Choose destination and clone').click();await wait(()=>document.body.dataset.openedWorkspace==='cloned-workspace');})()`);
  assert.equal(clones,2);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}await wait(()=>!document.querySelector('[aria-label="Clone native repository"]'));button('Clone and edit').click();await wait(()=>button('Refresh SSH terminals'));button('Refresh SSH terminals').click();await wait(()=>[...document.querySelectorAll('option')].some(o=>o.value==='ssh-session'));edit(document.querySelector('[aria-label="Clone destination"]'),'ssh-session');await new Promise(r=>setTimeout(r,20));button('Choose destination and clone').click();await wait(()=>document.body.dataset.openedWorkspace==='remote-workspace');})()`);
  assert.equal(sshClones,1);


  await window.loadFile(path.join(root,'index.html'),{query:{auth:'1'}});
  await window.webContents.executeJavaScript(`(async()=>{${helpers}await wait(()=>document.querySelector('[aria-label="Git connection profile"]'));await wait(()=>[...document.querySelectorAll('option')].some(o=>o.value==='work'));edit(document.querySelector('[aria-label="Git connection profile"]'),'work');await new Promise(r=>setTimeout(r,20));button('Sign in with browser').click();await wait(()=>document.body.textContent.includes('ABCD-1234'));button('Open verification page').click();await new Promise(r=>setTimeout(r,50));button('Cancel sign-in').click();await wait(()=>document.body.textContent.includes('Previous credentials preserved'));})()`);
  assert.equal(opened,1);assert.equal(auth.state,'cancelled');
  console.log(JSON.stringify({status:'passed',profileIsolation:true,staleResponseGuard:true,issueDetails:true,requestDraftApproval:true,searchPreserved:true,browserModal:true,cancellation:true,profileBoundClone:true,cloneRejectionPreservesDraft:true,opensEditorWorkspace:true,sshDestinationUsesSelectedProfile:true,savedTimelineCollapsed:true,timelineTitlesEscaped:true}));
  clearTimeout(timer);window.destroy();app.exit(0);
 }catch(e){console.error(e.stack||e);clearTimeout(timer);if(window)window.destroy();app.exit(1);}
});
