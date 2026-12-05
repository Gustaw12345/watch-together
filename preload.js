const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wt', {
  info: () => ipcRenderer.invoke('app:info'),
  hostStart: () => ipcRenderer.invoke('host:start'),
  hostStop: () => ipcRenderer.invoke('host:stop'),
  hostRespond: (accept) => ipcRenderer.invoke('host:respond', accept),
  hostKick: () => ipcRenderer.invoke('host:kick'),
  hostSend: (msg) => ipcRenderer.send('host:send', msg),
  onHostEvent: (cb) => ipcRenderer.on('host:event', (_e, ev) => cb(ev)),
  netCheck: () => ipcRenderer.invoke('net:check'),
  captureSources: () => ipcRenderer.invoke('capture:sources'),
  captureChoose: (id) => ipcRenderer.invoke('capture:choose', id),
});
