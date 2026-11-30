const { contextBridge, ipcRenderer } = require('electron');
function call(action, value) {
  const result = ipcRenderer.sendSync('cloudcode-duck:action', action, value);
  if (!result?.ok) throw new Error(result?.error || 'The companion is unavailable.');
  return result.value;
}
contextBridge.exposeInMainWorld('cloudCodePet', Object.freeze({
isWindowVisible: () => {
    const result = ipcRenderer.sendSync('cloudcode-window:visible');
    if (!result?.ok) throw new Error('Window visibility is unavailable.');
    return result.value;
  },
  onWindowVisibility: callback => {
    const listener = (_event, visible) => callback(visible);
    ipcRenderer.on('cloudcode-window:visibility', listener);
    return () => ipcRenderer.removeListener('cloudcode-window:visibility', listener);
  },
  state: () => call('state'),
  submit: value => call('submit', value),
  expand: open => call('expand', open),
  openCloudCode: () => call('open'),
  stop: () => call('stop'),
  hide: () => ipcRenderer.send('cloudcode-duck:hide'),
  move: value => ipcRenderer.send('cloudcode-duck:move', value),
  beginDrag: () => call('drag'),
  savePosition: () => call('position'),
  passthrough: value => ipcRenderer.send('cloudcode-duck:passthrough', value),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('cloudcode-duck:state', listener);
    return () => ipcRenderer.removeListener('cloudcode-duck:state', listener);
  }
}));
