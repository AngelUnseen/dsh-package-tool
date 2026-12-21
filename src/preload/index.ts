import { contextBridge, ipcRenderer } from 'electron'
import type { PackConfig } from '../shared/types'

contextBridge.exposeInMainWorld('packApi', {
  cache: (selected: string[] = []) => ipcRenderer.invoke('cache:manage', selected),
  openLog: () => ipcRenderer.invoke('log:open'),
  platform: process.platform,
  chooseOutputDir: () => ipcRenderer.invoke('dialog:choose-output-dir'),
  loadConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (config: PackConfig) => ipcRenderer.invoke('config:save', config),
  startPack: (config: PackConfig) => ipcRenderer.invoke('pack:start', config),
  onProgress: (callback: (progress: unknown) => void) => {
    const listener = (_event: unknown, progress: unknown) => callback(progress)
    ipcRenderer.on('pack:progress', listener)
    return () => ipcRenderer.removeListener('pack:progress', listener)
  }
})
