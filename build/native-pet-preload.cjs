const {contextBridge,ipcRenderer}=require('electron');let next=0;const callbacks=new Map();
contextBridge.exposeInMainWorld('__TAURI_INTERNALS__',{invoke:(command,args)=>ipcRenderer.invoke('pet-command',command,JSON.parse(JSON.stringify(args||{},(_key,value)=>value&&typeof value.__TAURI_TO_IPC_KEY__==='function'?value.__TAURI_TO_IPC_KEY__():value))),transformCallback:fn=>{const id=++next;callbacks.set(id,fn);return id;},unregisterCallback:id=>callbacks.delete(id)});
contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__',{unregisterListener:()=>{}});
ipcRenderer.on('pet-event',(_event,event)=>callbacks.get(event.handler)?.({index:event.index,message:event.payload}));
