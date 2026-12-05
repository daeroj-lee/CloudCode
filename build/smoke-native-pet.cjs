const {app,BrowserWindow,ipcMain}=require('electron');const assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os');const {mkdtempSync}=require('node:fs');app.setPath('userData',mkdtempSync(path.join(os.tmpdir(),'cloudcode-native-pet-')));
const {once}=require('node:events');
const handlers=new Map();let window,submitted,reviewed,commandDecision;let snapshot={revision:1,settings:{enabled:true,alwaysOnTop:true,character:'orange-cat',scale:0.8,position:{x:20,y:20}},context:{workspaceId:'workspace',workspaceName:'Personal workspace',provider:'Selected model',model:'fixture',canSend:true,busy:false,messages:[]}};
let channelId,messageIndex=0;
const emit=(name,payload)=>{if(channelId)window.webContents.send('pet-event',{handler:channelId,index:messageIndex++,payload:name==='native-companion-state'?{kind:'state',state:payload}:{kind:'visibility',visible:payload}});};
ipcMain.handle('pet-command',(_event,command,args={})=>{if(command==='plugin:event|listen'){handlers.set(args.event,args.handler);return args.handler;}if(command==='plugin:event|unlisten')return;if(command==='companion_subscribe'){messageIndex=0;channelId=typeof args.channel==='object'?args.channel.id:Number(String(args.channel).split(':').pop());return;}if(command==='companion_state')return snapshot;if(command==='companion_action'){if(args.action==='review_approval')reviewed=args.value;if(args.action==='approve_command'||args.action==='reject_command')commandDecision={action:args.action,review:args.value};return;}if(command==='companion_submit'){assert.equal(args.revision,snapshot.revision);assert.equal(args.workspaceId,'workspace');submitted=args.text;return 'run';}throw Error('Unexpected companion command '+command);});
const timeout=setTimeout(()=>app.exit(1),30000);
app.whenReady().then(async()=>{window=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{preload:path.join(__dirname,'native-pet-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});window.webContents.setBackgroundThrottling(false);try{
 await window.loadFile(path.resolve(__dirname,'../dist-rust/index.rust.html'),{query:{pet:'1'}});
 await window.webContents.executeJavaScript(`(async()=>{for(let i=0;i<150&&!document.querySelector('.cat-pose-stack');i++)await new Promise(r=>setTimeout(r,20));if(!document.querySelector('.cat-pose-stack'))throw Error('Original cat assets missing');document.querySelector('.duck-status').click();await new Promise(r=>setTimeout(r,30));const field=document.querySelector('[aria-label="Message from desktop companion"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Companion shared chat');field.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,20));document.querySelector('[aria-label="Send companion message"]').click();})()`);
 await new Promise(r=>setTimeout(r,100));assert.equal(submitted,'Companion shared chat');
 assert.equal(await window.webContents.executeJavaScript("document.querySelector('textarea').value"),'', 'Accepted companion prompt must clear');
 for(const scale of [1,1.25,1.5]){
  window.webContents.setZoomFactor(scale);
  assert.equal(await window.webContents.executeJavaScript(`(()=>{const control=document.querySelector('[aria-label="Hide desktop companion"]');const css=getComputedStyle(control);const box=control.getBoundingClientRect();return css.opacity !== '0' && control.offsetWidth>=24 && control.offsetHeight>=24 && box.width>0 && box.height>0 && box.right<=innerWidth;})()`),true,`Companion hide control at ${scale*100}% zoom`);
 }
 window.webContents.setZoomFactor(1);
snapshot={...snapshot,revision:2,context:{...snapshot.context,busy:true,status:'Working',streaming:'Observed reply'}};emit('native-companion-state',snapshot);await new Promise(r=>setTimeout(r,100));assert.equal(await window.webContents.executeJavaScript("document.querySelector('.cat-pose-stack').dataset.action"),'eating');
 emit('native-companion-visibility',false);await new Promise(r=>setTimeout(r,100));assert.equal(await window.webContents.executeJavaScript("document.documentElement.dataset.windowHidden"),'true');assert.equal(await window.webContents.executeJavaScript("getComputedStyle(document.querySelector('.cat-pose-stack')).animationPlayState"),'paused');
 emit('native-companion-visibility',true);snapshot={...snapshot,revision:3,settings:{...snapshot.settings,character:'duck'},context:{...snapshot.context,busy:false,messages:[{role:'user',content:submitted},{role:'assistant',content:'Shared result'}]}};emit('native-companion-state',snapshot);await new Promise(r=>setTimeout(r,100));assert.ok(await window.webContents.executeJavaScript("Boolean(document.querySelector('svg[role=img]'))"));assert.ok(await window.webContents.executeJavaScript("document.body.textContent.includes('Shared result')"));
 const waitForCompanion=()=>window.webContents.executeJavaScript(`(async()=>{
   for(let i=0;i<150&&!document.querySelector('.duck-desktop');i++)await new Promise(resolve=>setTimeout(resolve,20));
   if(!document.querySelector('.duck-desktop'))throw Error('Companion did not render');
   return {expanded:cloudCodePet.state().expanded,panel:Boolean(document.querySelector('.duck-chat'))};
 })()`);
 const reloadCompanion=async()=>{
   const loaded=once(window.webContents,'did-finish-load');
   window.webContents.reload();
   await loaded;
   return waitForCompanion();
 };
 assert.deepEqual(await waitForCompanion(),{expanded:true,panel:true});
 assert.deepEqual(await reloadCompanion(),{expanded:true,panel:true},'Expanded companion must survive a renderer reload');
 await window.webContents.executeJavaScript("document.querySelector('[aria-label=\"Collapse companion chat\"]').click()");
 assert.deepEqual(await reloadCompanion(),{expanded:false,panel:false},'Explicit collapse must survive a renderer reload');
 const review={workspaceId:'other-workspace',chatId:'chat',runId:'run',approvalId:'approval',expiresAt:Date.now()+60000};
 window.webContents.send('pet-event',{handler:channelId,index:messageIndex++,payload:{kind:'approval-review',review}});
 await new Promise(resolve=>setTimeout(resolve,100));
 await window.webContents.executeJavaScript(`(()=>{
   if(cloudCodePet.state().layout.pet.y<28)throw Error('The interactive pet region must be clear of the compositor edge');
   const button=document.querySelector('.duck-status');
   if(button.textContent!=='Review approval'||!button.checkVisibility()||document.querySelector('.duck-chat'))throw Error('Review button must be visible while collapsed');
   button.click();
 })()`);
 await new Promise(resolve=>setTimeout(resolve,100));assert.deepEqual(reviewed,review);
 const commandReview={...review,approvalId:'command',command:'pwd; printf fixture',commandTarget:'SSH: demo · /tmp/fixture'};
 window.webContents.send('pet-event',{handler:channelId,index:messageIndex++,payload:{kind:'approval-review',review:commandReview}});
 await new Promise(resolve=>setTimeout(resolve,100));
 await window.webContents.executeJavaScript(`(async()=>{
   document.querySelector('.duck-status').click();
   for(let i=0;i<100&&!document.querySelector('[aria-label="Command approval"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
   const card=document.querySelector('[aria-label="Command approval"]');
   if(!card?.checkVisibility()||card.querySelector('pre').textContent!=='pwd; printf fixture'||!card.textContent.includes('SSH: demo · /tmp/fixture'))throw Error('Exact command or host missing from pet approval');
   [...card.querySelectorAll('button')].find(button=>button.textContent==='Approve command').click();
 })()`);
 await new Promise(resolve=>setTimeout(resolve,100));
 assert.deepEqual(commandDecision,{action:'approve_command',review:commandReview});
 console.log('Native companion UI passed: original poses, chat submission, shared reply, hidden pause, character switching, and expansion recovery.');clearTimeout(timeout);app.exit(0);
}catch(error){console.error(error);clearTimeout(timeout);app.exit(1);}});
