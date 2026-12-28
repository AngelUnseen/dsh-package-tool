const { contextBridge, ipcRenderer } = require('electron')

if (location.search === '?update=1') {
  contextBridge.exposeInMainWorld('updateApi', {
    action: value => ipcRenderer.send('update:action', value),
    watch: callback => ipcRenderer.on('update:state', (_, state) => callback(state))
  })
} else {
  contextBridge.exposeInMainWorld('aboutApi', {
    close: () => ipcRenderer.send('about:close'),
    update: () => ipcRenderer.send('about:update'),
    copy: () => ipcRenderer.invoke('about:copy')
  })
}
