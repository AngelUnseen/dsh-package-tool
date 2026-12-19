import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { PackConfig, PackProgress } from '../shared/types'
import { NODE_MIN_VERSION, atLeastVersion, DSH_REGISTRY, NODE_MIRROR } from '../shared/constants'

const CONFIG_FILE = () => join(app.getPath('userData'), 'pack-config.json')

let mainWindow: BrowserWindow | null = null
let packing = false

function emit(progress: PackProgress) {
  mainWindow?.webContents.send('pack:progress', progress)
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

/**
 * P1 占位：推送稳定 phase 标识（与设计规范 5 步对齐），前端按标识直映点亮时间线。
 * P2 将把每步替换为真实的取料 + 组装 + electron-builder，地址取自 shared/constants。
 */
async function runPack(config: PackConfig): Promise<void> {
  // 让常量参与流程，避免 P2 接手时遗漏取料源配置（当前仅记录，不做真实下载）
  void DSH_REGISTRY
  void NODE_MIRROR

  const steps: Array<[string, number, string]> = [
    ['check-dsh', 10, `检查 dsh ${config.dshVersion} 是否存在…（占位）`],
    ['check-node', 25, `检查 Node.js ${config.nodePackages} 是否存在…（占位）`],
    ['download-dsh', 50, `连接制品库，下载 DSH 发行包…（占位，源：${DSH_REGISTRY}）`],
    ['download-node', 70, `下载 Node.js 运行时…（占位，源：${NODE_MIRROR}）`],
    ['build-installer', 100, 'electron-builder 正在生成安装包…（占位，配置已落盘）']
  ]
  for (const [phase, percent, message] of steps) {
    if (!packing) break
    emit({ phase, percent, message, level: percent === 100 ? 'success' : 'info' })
    await wait(400)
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
