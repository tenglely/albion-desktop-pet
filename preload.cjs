const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('petAPI', {
  drag: (dx, dy) => ipcRenderer.send('pet-drag', dx, dy),
  setSize: s => ipcRenderer.send('pet-resize', s),
  setIgnoreMouse: ignore => ipcRenderer.send('pet-set-ignore', !!ignore),
  setHints: on => ipcRenderer.send('pet-hints', on),
  setAlwaysOnTop: (on) => ipcRenderer.send('pet-toggle-always-on-top', on),
  onCommand: cb => ipcRenderer.on('pet-cmd', (_e, cmd) => cb(cmd)),
  // 角色管理
  installedModels: () => ipcRenderer.invoke('pet-installed-models'),
  currentModel: () => ipcRenderer.invoke('pet-current-model'),
  download: id => ipcRenderer.invoke('pet-download', id),
  switchModel: id => ipcRenderer.invoke('pet-switch-model', id),
  closeManager: () => ipcRenderer.send('pet-close-manager'),
  onDownloadProgress: cb => ipcRenderer.on('pet-download-progress', (_e, p) => cb(p)),
  onManagerMode: cb => ipcRenderer.on('pet-manager-mode', (_e, mode) => cb(mode)),
  onCharactersUpdated: cb => ipcRenderer.on('pet-characters-updated', cb),
});
