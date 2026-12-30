const { contextBridge, ipcRenderer } = require('electron')

// 渲染层只拿到受控的方法，不接触 ipcRenderer 本身。
// 鉴权请求全部由主进程用 authSession.fetch 发出，规避 file:// 的 CORS 限制。
contextBridge.exposeInMainWorld('loginApi', {
  bootstrap: () => ipcRenderer.invoke('login:bootstrap'),
  submit: (payload) => ipcRenderer.invoke('login:submit', payload),
  clear: () => ipcRenderer.invoke('login:clear'),
  retryBoot: () => ipcRenderer.invoke('status:retry')
})

if (['win32', 'linux'].includes(process.platform)) {
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.windowsTitlebar = ''
  }, { once: true })
}
