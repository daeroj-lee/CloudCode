const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os');
const {mkdtempSync}=require('node:fs');app.setPath('userData',mkdtempSync(path.join(os.tmpdir(),'cloudcode-comfy-ui-')));
let state={settings:{enabled:true,url:'http://127.0.0.1:8188',sshAlias:'',localPort:8188,remotePort:8188,legacyProfileId:''},workflows:[{id:'original',name:'Original workflow',graph:{1:{class_type:'SaveImage',inputs:{}}}}],jobs:[]},rejected=false,cancelled=false;
ipcMain.handle('rust-ui:command',(_e,cmd,args={})=>{
 if(cmd==='comfy_state')return state;
 if(cmd==='comfy_output'){const b=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64');return b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);}
 if(cmd==='comfy_workflow'){state.workflows.push({id:'copy',name:args.name,graph:args.graph});return state.workflows.at(-1);}
 if(cmd==='comfy_generate'){if(!rejected){rejected=true;throw Error('Generation rejected; workflow preserved.');}const job={id:'job',state:'Running',note:'Executing selected workflow',outputs:[]};state.jobs.push(job);return job;}
 if(cmd==='comfy_cancel'){assert.equal(args.jobId,'job');cancelled=true;state.jobs[0].state='Cancelled';state.jobs[0].note='Only this job cancelled';return;}
 throw Error('Unexpected ComfyUI command '+cmd);
});
const timer=setTimeout(()=>app.exit(1),30000);
app.whenReady().then(async()=>{const window=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{preload:path.join(__dirname,'rust-ui-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});try{
 await window.loadFile(path.resolve(__dirname,'../dist-rust/index.rust.html'),{query:{comfy:'1'}});
 await window.webContents.executeJavaScript(`(async()=>{const wait=async fn=>{for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('Missing ComfyUI state '+fn);};const button=t=>[...document.querySelectorAll('button')].find(b=>b.textContent===t);await wait(()=>document.querySelector('select option[value="original"]'));const select=document.querySelector('select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,'original');select.dispatchEvent(new Event('change',{bubbles:true}));await wait(()=>document.querySelector('textarea').value.includes('SaveImage'));button('Save new workflow copy').click();await wait(()=>document.querySelector('option[value="copy"]'));button('Generate with approval').click();await wait(()=>document.body.textContent.includes('Generation rejected'));if(!document.querySelector('textarea').value.includes('SaveImage'))throw Error('Rejected generation lost workflow');button('Generate with approval').click();await wait(()=>button('Cancel generation'));button('Cancel generation').click();await wait(()=>document.body.textContent.includes('Only this job cancelled'));})()`);
 state.jobs[0]={id:'job',state:'Completed',note:'fixture output',outputs:['fixture.png']};
 await window.webContents.executeJavaScript(`(async()=>{for(let i=0;i<200&&! [...document.querySelectorAll('button')].some(b=>b.textContent==='Preview output');i++)await new Promise(r=>setTimeout(r,20));[...document.querySelectorAll('button')].find(b=>b.textContent==='Preview output').click();for(let i=0;i<100&&!document.querySelector('img')?.naturalWidth;i++)await new Promise(r=>setTimeout(r,20));if(!document.querySelector('img')?.naturalWidth)throw Error('Generated image preview did not decode');})()`);
 assert.equal(state.workflows.length,2);assert.equal(state.workflows[0].id,'original');assert.ok(cancelled);console.log('Native ComfyUI UI passed: workflow copies, rejection retention, generation and job-specific cancellation.');clearTimeout(timer);app.exit(0);
 }catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});
