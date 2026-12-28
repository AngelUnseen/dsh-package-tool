const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aboutApi', {
  close: () => ipcRenderer.send('about:close')
})

if (location.search === '?update=1') {
  contextBridge.exposeInMainWorld('updateApi', {
    action: value => ipcRenderer.send('update:action', value),
    watch: callback => ipcRenderer.on('update:state', (_, state) => callback(state))
  })
}
