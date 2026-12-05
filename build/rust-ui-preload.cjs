const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', Object.freeze({ invoke: (command, args) => ipcRenderer.invoke('rust-ui:command', command, args), transformCallback: (() => { let next = 0; return () => ++next; })() }));
contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => {} });
