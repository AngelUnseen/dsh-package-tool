import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { PackConfig, PackProgress } from '../shared/types'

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
  if (!config.outputDir.trim()) return '请选择输出目录'
  try {
    new URL(config.loginUrl)
    new URL(config.authUrl)
  } catch {
    return '登录页 / 鉴权接口地址不是合法的 URL'
  }
  return null
}

/** P1 占位：仅模拟阶段进度并落盘配置。P2 将替换为取料 + 组装 + electron-builder。 */
async function runPack(config: PackConfig): Promise<void> {
  const steps: Array<[string, number, string]> = [
    ['校验参数', 5, '参数校验通过'],
    ['准备物料', 20, '占位：联网拉取 DSH 发行包 / Node 运行时 / nodejs 依赖'],
    ['组装应用', 50, '占位：注入鉴权门、预热时序、插件挂载脚本'],
    ['构建安装包', 80, '占位：调用 electron-builder 产出目标包'],
    ['完成', 100, '占位流程结束，配置已落盘']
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
