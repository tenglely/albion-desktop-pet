const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('petAPI', {
  drag: (dx, dy) => ipcRenderer.send('pet-drag', dx, dy),
  setSize: s => ipcRenderer.send('pet-resize', s),
  setHints: on => ipcRenderer.send('pet-hints', on),
  setAlwaysOnTop: (on) => ipcRenderer.send('pet-toggle-always-on-top', on),
  onCommand: cb => ipcRenderer.on('pet-cmd', (_e, cmd) => cb(cmd)),
});
