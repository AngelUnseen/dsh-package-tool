const { contextBridge, ipcRenderer } = require('electron')

// 只暴露「立即更新」「稍后提醒/关闭」动作，不向渲染层传递下载地址或安装参数。
contextBridge.exposeInMainWorld('noticeApi', {
  action: value => ipcRenderer.send('update-notice:action', value)
})
