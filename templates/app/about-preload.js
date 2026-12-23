const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aboutApi', {
  close: () => ipcRenderer.send('about:close')
})
