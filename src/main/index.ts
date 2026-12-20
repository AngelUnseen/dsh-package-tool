import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DEFAULT_CONFIG, type PackConfig, type PackProgress } from '../shared/types'
import { NODE_MIN_VERSION, VERSION_RE, validProfile, atLeastVersion } from '../shared/constants'
import {
  checkDshVersion,
  checkNodeVersion,
  checkPnpmVersion,
  checkPythonVersion,
  fetchDsh,
  extractNode,
  extractPnpm,
  extractPython,
  installDsh,
  fetchPnpm,
  fetchPython,
  writeRuntimeManifest,
  fetchNodeRuntime
} from './pack/materials'
import { assembleApp } from './pack/assemble'
import { runBuilder } from './pack/run-builder'
import { appendFileSync } from 'node:fs'

const CONFIG_FILE = () => join(app.getPath('userData'), 'pack-config.json')

let mainWindow: BrowserWindow | null = null
let packing = false

function diagnostic(message: string) {
  try {
    appendFileSync(join(app.getPath('userData'), 'pack.log'), new Date().toISOString() + ' ' + message + '\n')
  } catch {
    // 日志目录不可写时仍允许报告原始错误。
  }
}

process.on('uncaughtExceptionMonitor', (error) => diagnostic(error.stack ?? error.message))
app.on('before-quit', () => diagnostic('工具退出，打包中=' + packing))

function emit(progress: PackProgress) {
  if (progress.level === 'error') diagnostic(progress.message)
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
  mainWindow.webContents.send('pack:progress', progress)
}

// 只接收当前表单字段。旧配置缺失的新版本号沿用默认值，IPC 必填项缺失则交给校验提示。
function normalizeConfig(input: unknown, loading = false): PackConfig {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const config = { ...DEFAULT_CONFIG }
  for (const key of Object.keys(config) as (keyof PackConfig)[]) {
    const value = raw[key]
    if (key === 'packageType') {
      if (value === 'windows-exe' || value === 'fangde-deb') config[key] = value
    } else if (typeof value === 'string') {
      config[key] = value.trim()
    } else if (!loading && key !== 'pnpmVersion' && key !== 'pythonVersion') {
      config[key] = ''
    }
  }
  return config
}

async function saveConfig(config: PackConfig) {
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(CONFIG_FILE(), JSON.stringify(config, null, 2), 'utf-8')
}

function validate(config: PackConfig): string | null {
  if (!VERSION_RE.test(config.productVersion)) return '请填写有效的产物版本'
  if (!config.dshVersion.trim()) return '请填写 dsh 版本'
  if (!config.loginUrl.trim()) return '请填写内网登录页地址'
  if (!config.authUrl.trim()) return '请填写内网鉴权接口地址'
  if (!validProfile(config.profile)) return '请填写有效的 profile 目录名'
  if (!config.nodePackages.trim()) return '请填写 Node.js 版本'
  if (!atLeastVersion(config.nodePackages, NODE_MIN_VERSION)) return `Node.js 版本需 ≥ ${NODE_MIN_VERSION}`
  if (![config.dshVersion, config.nodePackages, config.pnpmVersion, config.pythonVersion].every(v => VERSION_RE.test(v))) return '请填写有效的版本号'
  if ((config.packageType === 'windows-exe' ? 'win32' : 'linux') !== process.platform) return '请在目标系统上构建对应平台的离线运行时'
  if (!config.outputDir.trim()) return '请选择输出目录'
  try {
    new URL(config.loginUrl)
    new URL(config.authUrl)
  } catch {
    return '登录页 / 鉴权接口地址不是合法的 URL'
  }
  return null
}

/** P2：真实取料 + 组装 + electron-builder。推送稳定 phase 标识，前端按标识点亮 时间线。 */
async function runPack(config: PackConfig): Promise<void> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'dsh-pack-'))
  const progress = (received: number, total?: number) =>
    emit({ phase, percent, level: 'info', message: '', download: { received, total } })
  let phase = 'check-dsh'
  let percent = 0
  const log = (message: string) => emit({ phase, percent, message, level: 'info' })

  try {
    phase = 'check-dsh'
    percent = 10
    log(`检查 DSH 版本 ${config.dshVersion}…`)
    await checkDshVersion(config.dshVersion)

    phase = 'check-node'
    percent = 20
    log(`检查 Node.js 版本 ${config.nodePackages}…`)
    await checkNodeVersion(config.nodePackages, process.platform)

    phase = 'check-pnpm'
    percent = 25
    log('检查 pnpm 版本 ' + config.pnpmVersion + '…')
    await checkPnpmVersion(config.pnpmVersion)

    phase = 'check-python'
    percent = 30
    log('检查 Python 版本 ' + config.pythonVersion + '…')
    const pythonBuild = await checkPythonVersion(config.pythonVersion)

    phase = 'download-dsh'
    percent = 35
    log('下载 DSH 主包…')
    await fetchDsh(config.dshVersion, stagingDir, progress)

    phase = 'download-node'
    percent = 55
    log('下载 Node.js 运行时…')
    const nodeArchive = await fetchNodeRuntime(config.nodePackages, process.platform, stagingDir, progress)

    phase = 'download-pnpm'
    percent = 65
    log('下载 pnpm ' + config.pnpmVersion)
    await fetchPnpm(config.pnpmVersion, stagingDir, progress)

    phase = 'download-python'
    percent = 75
    log('下载 Python ' + config.pythonVersion)
    const pythonArchive = await fetchPython(config.pythonVersion, pythonBuild, stagingDir, progress)

    phase = 'extract-runtime'
    percent = 80
    log('下载完成，解压 Node.js 运行时…')
    await extractNode(stagingDir, nodeArchive)
    log('解压 pnpm…')
    await extractPnpm(stagingDir)
    log('解压 Python…')
    await extractPython(config.pythonVersion, stagingDir, pythonArchive)
    await writeRuntimeManifest(stagingDir, config)

    phase = 'build-installer'
    percent = 85
    log('正在安装 DSH 依赖…')
    await installDsh(stagingDir, log)
    log('DSH 依赖安装完成')
    log('组装鉴权门、预热时序与插件挂载入口…')
    await assembleApp(stagingDir, config, log)
    const outputs = await runBuilder(stagingDir, config, log)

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
      return normalizeConfig(JSON.parse(raw), true)
    } catch {
      return null
    }
  })

  ipcMain.handle('config:save', async (_event, input: unknown) => {
    await saveConfig(normalizeConfig(input))
    return true
  })

  ipcMain.handle('pack:start', async (_event, input: unknown) => {
    if (packing) return { ok: false, error: '已有打包任务在进行中' }
    packing = true
    try {
      const config = normalizeConfig(input)
      const problem = validate(config)
      if (problem) return { ok: false, error: problem }
      await saveConfig(config)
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
    title: `dsh 内网应用打包工具 v${app.getVersion()}`,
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
  mainWindow.on('page-title-updated', event => event.preventDefault())
  mainWindow.webContents.on('render-process-gone', (_, details) => {
    diagnostic('页面进程退出 ' + details.reason + ' ' + details.exitCode)
    if (details.reason !== 'clean-exit') dialog.showErrorBox('打包工具页面异常退出', details.reason)
  })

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
