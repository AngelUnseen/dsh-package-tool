import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { PackConfig, PackProgress } from '../shared/types'
import { NODE_MIN_VERSION, atLeastVersion } from '../shared/constants'
import {
  checkDshVersion,
  checkNodeVersion,
  fetchDshAndPnpm,
  fetchNodeRuntime,
  archiveResources
} from './pack/materials'
import { assembleApp } from './pack/assemble'
import { buildInstaller } from './pack/builder'

const CONFIG_FILE = () => join(app.getPath('userData'), 'pack-config.json')

let mainWindow: BrowserWindow | null = null
let packing = false

function emit(progress: PackProgress) {
  mainWindow?.webContents.send('pack:progress', progress)
}

function validate(config: PackConfig): string | null {
  if (!config.dshVersion.trim()) return '请填写 dsh 版本'
  if (!config.loginUrl.trim()) return '请填写内网登录页地址'
  if (!config.authUrl.trim()) return '请填写内网鉴权接口地址'
  if (!config.profile.trim()) return '请填写 profile'
  if (!config.nodePackages.trim()) return '请填写 Node.js 版本'
  if (!atLeastVersion(config.nodePackages, NODE_MIN_VERSION)) return `Node.js 版本需 ≥ ${NODE_MIN_VERSION}`
  if (!config.installerVersion.trim()) return '请填写安装包版本'
  if (!config.outputDir.trim()) return '请选择输出目录'
  try {
    new URL(config.loginUrl)
    new URL(config.authUrl)
  } catch {
    return '登录页 / 鉴权接口地址不是合法的 URL'
  }
  return null
}

/** P2：真实取料 + 组装 + electron-builder。推送稳定 phase 标识，前端按标识点亮 5 步时间线。 */
async function runPack(config: PackConfig): Promise<void> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'dsh-pack-'))
  let phase = 'check-dsh'
  let percent = 0
  const log = (message: string) => emit({ phase, percent, message, level: 'info' })

  try {
    phase = 'check-dsh'
    percent = 10
    log(`检查 dsh ${config.dshVersion} 是否存在…`)
    await checkDshVersion(config.dshVersion)

    phase = 'check-node'
    percent = 20
    log(`检查 Node.js ${config.nodePackages} 运行时是否存在…`)
    await checkNodeVersion(config.nodePackages, process.platform)

    phase = 'download-dsh'
    percent = 35
    log('连接 npmmirror，下载 DSH 发行包、依赖与 pnpm…')
    await fetchDshAndPnpm(config.dshVersion, stagingDir, log)

    phase = 'download-node'
    percent = 55
    log('下载 Node.js 运行时并解压…')
    await fetchNodeRuntime(config.nodePackages, process.platform, stagingDir, log)

    phase = 'build-installer'
    percent = 80
    log('组装鉴权门、预热时序与插件挂载入口…')
    await archiveResources(stagingDir, log)
    await assembleApp(stagingDir, config, log)
    const outputs = await buildInstaller(stagingDir, config, log)

    percent = 100
    emit({
      phase: 'build-installer',
      percent,
      message: `打包完成：${outputs.join('、')}`,
      level: 'success'
    })
  } finally {
    await rm(stagingDir, { recursive: true, force: true })
  }
}

function registerIpc() {
  ipcMain.handle('dialog:choose-output-dir', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('config:load', async () => {
    try {
      const raw = await readFile(CONFIG_FILE(), 'utf-8')
      return JSON.parse(raw)
    } catch {
      return null
    }
  })

  ipcMain.handle('config:save', async (_event, config: PackConfig) => {
    await mkdir(app.getPath('userData'), { recursive: true })
    await writeFile(CONFIG_FILE(), JSON.stringify(config, null, 2), 'utf-8')
    return true
  })

  ipcMain.handle('pack:start', async (_event, config: PackConfig) => {
    if (packing) return { ok: false, error: '已有打包任务在进行中' }
    const problem = validate(config)
    if (problem) return { ok: false, error: problem }

    packing = true
    await writeFile(CONFIG_FILE(), JSON.stringify(config, null, 2), 'utf-8')
    try {
      await runPack(config)
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      emit({ phase: '失败', percent: 0, message, level: 'error' })
      return { ok: false, error: message }
    } finally {
      packing = false
    }
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'dsh 内网应用打包工具',
    width: 1000,
    height: 720,
    // 固定尺寸：禁止用户拖拽缩放与最大化，避免布局在不同尺寸下出现滚动条
    resizable: false,
    maximizable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // 桌面打包工具不需要 File/Edit/View 菜单栏
  mainWindow.setMenu(null)

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  registerIpc()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
