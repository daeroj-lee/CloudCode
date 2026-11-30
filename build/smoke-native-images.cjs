const {app,BrowserWindow}=require('electron');
const {readFileSync,mkdtempSync}=require('node:fs');
const path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
app.setPath('userData',mkdtempSync(path.join(os.tmpdir(),'cloudcode-image-ui-')));
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false}});try{
 await win.loadURL('data:text/html,<html><body>Image conversion fixture</body></html>');
 const source=readFileSync(path.join(__dirname,'../src/native-image-attachments.mjs'),'utf8').replace('export async function','async function');
 const result=await win.webContents.executeJavaScript(`(async()=>{${source}
 const canvas=document.createElement('canvas');canvas.width=2000;canvas.height=1000;const ctx=canvas.getContext('2d');ctx.fillStyle='green';ctx.fillRect(0,0,2000,1000);
 const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));const images=await readImageAttachments([new File([blob],'fixture.png',{type:'image/png'})]);
 const bytes=Uint8Array.from(atob(images[0].data),c=>c.charCodeAt(0));const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}));const width=bitmap.width,height=bitmap.height;bitmap.close();
 let rejected=false;try{await readImageAttachments([new File(['<svg/>'],'unsafe.svg',{type:'image/svg+xml'})]);}catch{rejected=true;}
 let tooMany=false;try{await readImageAttachments(Array.from({length:3},()=>new File([blob],'image.png',{type:'image/png'})));}catch{tooMany=true;}
 return {width,height,bytes:bytes.length,jpeg:bytes[0]===255&&bytes[1]===216,rejected,tooMany};})()`);
 assert.equal(result.width,1280);assert.equal(result.height,640);assert.ok(result.jpeg&&result.bytes<=512*1024&&result.rejected&&result.tooMany);console.log(JSON.stringify({status:'passed',...result}));win.destroy();app.quit();
 }catch(error){console.error(error);app.exit(1);}});
