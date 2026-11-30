export async function readImageAttachments(files){
 if(files.length>2)throw new Error('Attach at most two images.');
 const results=[];
 for(const file of files){
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>8*1024*1024)throw new Error('Choose a PNG, JPEG or WebP image up to 8 MiB.');
  const bitmap=await createImageBitmap(file);
  try{
   if(!bitmap.width||!bitmap.height||bitmap.width*bitmap.height>24000000)throw new Error('Image dimensions exceed 24 megapixels.');
   const scale=Math.min(1,1280/Math.max(bitmap.width,bitmap.height));
   const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
   const ctx=canvas.getContext('2d');if(!ctx)throw new Error('Image conversion unavailable.');ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
   let data='';for(const quality of [.85,.65,.45]){data=canvas.toDataURL('image/jpeg',quality).split(',')[1];if(data&&data.length<=699052)break;}
   if(!data||data.length>699052)throw new Error('Resized image exceeds 512 KiB; choose a smaller image.');
   results.push({name:file.name.slice(0,80),data});canvas.width=canvas.height=1;
  }finally{bitmap.close();}
 }
 return results;
}
