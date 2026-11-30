const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', Object.freeze({ invoke: (command, args) => ipcRenderer.invoke('rust-ui:command', command, args) }));
