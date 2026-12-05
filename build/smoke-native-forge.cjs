const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const {mkdtempSync,writeFileSync}=require('node:fs');
const os=require('node:os'),path=require('node:path');
const root=mkdtempSync(path.join(os.tmpdir(),'cloudcode-forge-ui-'));
app.setPath('userData',path.join(root,'profile'));
const profiles=[{id:'personal',name:'Personal',provider:'github',host:'github.com',account:'personal-user'},{id:'work',name:'Work',provider:'github',host:'github.com',account:'work-user'}];
let publishes=0,auth=null,opened=0,cloneReject=true,clones=0,sshClones=0;const reads=[];let issueForms=0,issuePublishes=0,drafts=0,experts=0;
const reviews=new Map();
const prepare=(data,summary)=>{const id=`review-${drafts}-${publishes}-${issuePublishes}-${experts}`;reviews.set(id,data);return {id,summary,expiresInMs:90000};};
let localIssueRun;
ipcMain.handle('rust-ui:command',async(_e,command,args={})=>{
 if(command==='plugin:event|listen')return args.handler;
 if(command==='plugin:event|unlisten'||command==='companion_publish'||command==='runtime_active')return null;
 if(command==='agent_context_catalog')return {skills:[],builtinSkills:[]};
 if(command==='agent_chat_history')return {messages:[],offset:0,total:0};
 if(command==='agent_records'||command==='legacy_task_list')return [];
 if(command==='ide_settings')return {};
 if(command==='runtime_autoroute')return {providerIds:[],expertProviderIds:[],localOnly:false,maxEscalationsPerTask:3,confirmBeforeEscalation:true};
 if(command==='agent_start'){localIssueRun=args;return 'local-issue-run';}
 if(command==='issue_task_list')return [];
 if(command==='runtime_providers')return [{id:'draft-model',name:'Local fixture',kind:'ollama',model:'draft',baseUrl:''},{id:'gemma-fixture',name:'Mini Ollama fixture',kind:'ollama',model:'gemma4:26b-mlx',baseUrl:''}];
 if(command==='forge_draft'){
  assert.equal(args.connectionId,'work');
  assert.equal(args.input.repository,'Work/Services');drafts++;
  if(args.providerId==='c10dc0de-0000-4000-8000-000000000001')return {expertReview:prepare({expert:true},'Share synthetic draft notes with fixture Expert?')};
  assert.equal(args.providerId,'draft-model');
  return {draft:{title:'Reviewed fix',body:'Draft from the supplied notes'}};
 }
 if(command==='forge_confirm_expert'){
  assert.equal(reviews.get(args.reviewId)?.expert,true);reviews.delete(args.reviewId);experts++;
  return {title:'Reviewed issue',body:'Draft from the approved Expert'};
 }
 if(command==='forge_prepare_publish'){
  assert.equal(args.connectionId,'work');return prepare(args.publication,args.publication.input.body);
 }
 if(command==='forge_cancel_review'){reviews.delete(args.reviewId);return;}
 if(command==='forge_confirm_publish'){
  const publication=reviews.get(args.reviewId);assert.ok(publication);reviews.delete(args.reviewId);
  const {kind,input}=publication;
  if(kind==='issue'){
   assert.deepEqual(input,{repository:'Work/Services',title:'Reviewed issue',body:'Updated before approval'});
   issuePublishes++;return {number:17,name:input.title,body:input.body,state:'open'};
  }
  assert.equal(input.draft,true);publishes++;return {number:9,name:input.title,body:input.body,state:'open',draft:true};
 }
 if(command==='terminal_list')return args.workspaceId==='fixture-workspace' ? [{id:'ssh-session',target:{kind:'ssh',alias:'mini',root:'/project'},exited:false}] : [];
 if(command==='repository_clone_ssh'){assert.equal(args.workspaceId,'fixture-workspace');assert.equal(args.sessionId,'ssh-session');assert.equal(args.connectionId,'work');assert.equal(args.input.repository,'Work/Services');sshClones++;return {id:'remote-workspace',name:'Services',root:'C:/metadata/remote'};}
 if(command==='repository_clone'){assert.equal(args.connectionId,'work');assert.equal(args.input.repository,'Work/Services');assert.equal(args.input.branch,'main');clones++;if(cloneReject)throw Error('Clone rejected. Existing folders preserved.');return {id:'cloned-workspace',name:'Services',root:'C:/Fixture/Services'};}
 if(command==='repository_clone_cancel')return;
 if(command==='forge_connections')return profiles;
 if(command==='forge_auth_start'){assert.equal(args.connection.id,'work');auth={sessionId:'fixture',profileId:'work',name:'Work',state:'waiting',code:'ABCD-1234',url:'https://github.com/login/device',message:'Approve this account in your browser.'};return auth;}
 if(command==='forge_auth_state')return auth;
 if(command==='forge_auth_open'){assert.equal(args.sessionId,'fixture');opened++;return;}
 if(command==='forge_auth_cancel'){auth={...auth,state:'cancelled',code:'',url:'',message:'Sign-in cancelled. Previous credentials preserved.'};return;}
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
   button('Pull Requests').click();await wait(()=>button('New pull request')&&!button('New pull request').disabled);
   edit(document.querySelector('[aria-label="Drafting model"]'),'draft-model');edit(document.querySelector('[aria-label="Ask AI to draft"]'),'Describe my verified changes.');button('Draft with AI').click();
   await wait(()=>document.querySelector('[aria-label="Request title"]')?.value==='Reviewed fix');
   if(document.querySelector('[aria-label="Ask AI to draft"]').value!=='')throw Error('Accepted AI prompt did not clear');edit(document.querySelector('[aria-label="Request source"]'),'fix/issue-1');edit(document.querySelector('[aria-label="Request target"]'),'main');edit(document.querySelector('[aria-label="Request description"]'),'Actual test results');
   (await wait(()=>button('Review and publish')&&!button('Review and publish').disabled&&button('Review and publish'))).click();
   const review=await wait(()=>document.querySelector('dialog[open]'));
   if(document.activeElement?.textContent!=='Cancel'||!review.textContent.includes('Actual test results'))throw Error('Review did not show the exact PR draft with Cancel focused');
   review.dispatchEvent(new Event('cancel',{cancelable:true}));await wait(()=>document.body.textContent.includes('Publishing cancelled'));
   if(document.querySelector('[aria-label="Request title"]').value!=='Reviewed fix')throw Error('Rejected approval lost draft');
  })()`);
  assert.equal(publishes,0);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}button('Review and publish').click();(await wait(()=>button('Publish on Git provider'))).click();await wait(()=>document.body.textContent.includes('#9 Reviewed fix'));})()`);
  assert.equal(issueForms,1);assert.equal(publishes,1);assert.equal(drafts,1);assert.equal(issuePublishes,0);assert.ok(reads.some(r=>r.kind==='issue'));
  await window.webContents.executeJavaScript(`(async()=>{${helpers}(await wait(()=>button('Back to pull requests'))).click();await wait(()=>button('Back to repositories'));(await wait(()=>button('Back to repositories'))).click();await wait(()=>button('Clone and edit'));button('Clone and edit').click();await wait(()=>document.querySelector('[aria-label="Clone native repository"]'));button('Choose destination and clone').click();await wait(()=>document.body.textContent.includes('Clone rejected'));if(document.querySelector('[aria-label="Clone folder"]').value!=='Services')throw Error('Rejected clone lost folder draft');})()`);
  cloneReject=false;
  await window.webContents.executeJavaScript(`(async()=>{${helpers}button('Choose destination and clone').click();await wait(()=>document.body.dataset.openedWorkspace==='cloned-workspace');})()`);
  assert.equal(clones,2);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}await wait(()=>!document.querySelector('[aria-label="Clone native repository"]'));button('Clone and edit').click();await wait(()=>button('Refresh SSH terminals'));button('Refresh SSH terminals').click();await wait(()=>[...document.querySelectorAll('option')].some(o=>o.value==='ssh-session'));edit(document.querySelector('[aria-label="Clone destination"]'),'ssh-session');await new Promise(r=>setTimeout(r,20));button('Choose destination and clone').click();await wait(()=>document.body.dataset.openedWorkspace==='remote-workspace');})()`);
  assert.equal(sshClones,1);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}
   (await wait(()=>button('Issues')&&!button('Issues').disabled&&button('Issues'))).click();
   await wait(()=>button('New issue')&&!button('New issue').disabled);
   edit(document.querySelector('[aria-label="AI mode"]'),'unity');
   (await wait(()=>button('Use as app default'))).click();await wait(()=>sessionStorage.getItem('cloudcode-ai-mode')==='unity');
   edit(document.querySelector('[aria-label="AI mode"]'),'default');
   edit(document.querySelector('[aria-label="Ask AI to draft"]'),'Write a bug report.');
   button('Draft with AI').click();
   (await wait(()=>document.querySelector('dialog[open] button'))).click();
   await wait(()=>document.body.textContent.includes('Expert request dismissed'));
   if(document.querySelector('[aria-label="Ask AI to draft"]').value!=='Write a bug report.')throw Error('Rejected Expert lost the prompt');
  })()`);
  assert.equal(experts,0);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}
   button('Draft with AI').click();(await wait(()=>button('Send to Expert'))).click();
   const description=await wait(()=>document.querySelector('[aria-label="Issue description"]'));
   edit(description,'Updated before approval');button('Review and publish').click();
   (await wait(()=>document.querySelector('dialog[open] button'))).click();
   await wait(()=>document.body.textContent.includes('Publishing cancelled'));
   if(description.value!=='Updated before approval')throw Error('Rejected issue approval lost edits');
  })()`);
  assert.equal(issuePublishes,0);assert.equal(drafts,3);assert.equal(experts,1);
  await window.webContents.executeJavaScript(`(async()=>{${helpers}button('Review and publish').click();(await wait(()=>button('Publish on Git provider'))).click();await wait(()=>document.body.textContent.includes('#17 Reviewed issue'));})()`);
  assert.equal(issuePublishes,1);



  await window.loadFile(path.join(root,'index.html'),{query:{auth:'1'}});
  await window.webContents.executeJavaScript(`(async()=>{${helpers}await wait(()=>document.querySelector('[aria-label="Git connection profile"]'));await wait(()=>[...document.querySelectorAll('option')].some(o=>o.value==='work'));edit(document.querySelector('[aria-label="Git connection profile"]'),'work');await new Promise(r=>setTimeout(r,20));button('Sign in with browser').click();await wait(()=>document.body.textContent.includes('ABCD-1234'));button('Open verification page').click();await new Promise(r=>setTimeout(r,50));button('Cancel sign-in').click();await wait(()=>document.body.textContent.includes('Previous credentials preserved'));})()`);
  assert.equal(opened,1);assert.equal(auth.state,'cancelled');
  await window.loadFile(path.join(root,'index.html'),{query:{workspace:'1'}});
  await window.webContents.executeJavaScript(`(async()=>{${helpers}
   const prompt=()=>document.querySelector('[aria-label="Native agent prompt"]');
   await wait(()=>prompt()?.value==='Review issue #1 in Work/Services.');
   if(!button('Send task').disabled)throw Error('Unconnected SSH workspace allowed task execution');
   edit(document.querySelector('[aria-label="Use local workspace"]'),'local-workspace');
   await wait(()=>prompt()?.value==='Review issue #1 in Work/Services.'&&!button('Send task').disabled);
   button('Send task').click();
   await wait(()=>prompt()?.value==='');
  })()`);
  assert.equal(localIssueRun.workspaceId,'local-workspace');
  assert.equal(localIssueRun.sessionId,'00000000-0000-0000-0000-000000000000');
  assert.equal(localIssueRun.providerId,'gemma-fixture');
  assert.equal(localIssueRun.plan,true);
  console.log(JSON.stringify({status:'passed',profileIsolation:true,staleResponseGuard:true,issueDetails:true,requestDraftApproval:true,searchPreserved:true,browserModal:true,cancellation:true,profileBoundClone:true,cloneRejectionPreservesDraft:true,opensEditorWorkspace:true,sshDestinationUsesSelectedProfile:true,savedTimelineCollapsed:true,timelineTitlesEscaped:true,localIssueChatPreservesDraftAndModel:true}));
  clearTimeout(timer);window.destroy();app.exit(0);
 }catch(e){console.error(e.stack||e);clearTimeout(timer);if(window)window.destroy();app.exit(1);}
});
