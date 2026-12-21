import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DEFAULT_CONFIG, type AuthMethod, type PackConfig, type PackProgress } from '../shared/types'
import { AUTH_METHODS, NODE_MIN_VERSION, VERSION_RE, validAuthBaseUrl, validProfile, atLeastVersion } from '../shared/constants'
import { prepareMaterials } from './pack/materials'
import { timed } from './pack/cache'
import { assembleApp } from './pack/assemble'
import { buildInDocker, DockerError, useDocker } from './pack/docker'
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
    } else if (key === 'authMethod') {
      if (AUTH_METHODS.some((m) => m.id === value)) config.authMethod = value as AuthMethod
      else if (!loading) throw new Error('请选择有效的鉴权方式')
    } else if (typeof value === 'string') {
      (config as unknown as Record<string, string>)[key] = value.trim()
    } else if (!loading && key !== 'pnpmVersion' && key !== 'pythonVersion') {
      (config as unknown as Record<string, string>)[key] = ''
    }
  }
  // 旧配置迁移：只有 loginUrl/authUrl 时，从鉴权接口推导鉴权根地址。
  if (loading && !Object.hasOwn(raw, 'authBaseUrl')) {
    for (const legacy of [raw.authUrl, raw.loginUrl]) {
      if (typeof legacy !== 'string') continue
      try {
        const { origin } = new URL(legacy)
        if (!validAuthBaseUrl(origin)) continue
        config.authBaseUrl = origin
        break
      } catch { /* 继续尝试下一个旧地址 */ }
    }
  }
  return config
}

async function saveConfig(config: PackConfig) {
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(CONFIG_FILE(), JSON.stringify(config, null, 2), 'utf-8')
}

function validate(config: PackConfig): string | null {
  if (!VERSION_RE.test(config.productVersion)) return '请填写有效的应用版本，例如 1.0.0'
  if (!config.dshVersion.trim()) return '请填写 dsh 版本'
  if (!config.authBaseUrl.trim()) return '请填写内网鉴权地址'
  if (!AUTH_METHODS.some((m) => m.id === config.authMethod)) return '请选择有效的鉴权方式'
  if (!validProfile(config.profile)) return '请填写有效的 profile 目录名'
  if (!config.nodePackages.trim()) return '请填写 Node.js 版本'
  if (!atLeastVersion(config.nodePackages, NODE_MIN_VERSION)) return `Node.js 版本需 ≥ ${NODE_MIN_VERSION}`
  if (![config.dshVersion, config.nodePackages, config.pnpmVersion, config.pythonVersion].every(v => VERSION_RE.test(v))) return '请填写有效的版本号'
  if (!useDocker(config.packageType) && (config.packageType === 'windows-exe' ? 'win32' : 'linux') !== process.platform) {
    return config.packageType === 'windows-exe' ? '请在 Windows 上制作 Windows 安装包。' : '请在 Linux 或装有 Docker Desktop 的 Windows 上制作方德安装包。'
  }
  if (!config.outputDir.trim()) return '请选择输出目录'
  if (!validAuthBaseUrl(config.authBaseUrl)) return '请填写有效的 HTTP(S) 鉴权地址'
  return null
}

function failureMessage(error: unknown, step: string): string {
  const detail = error instanceof Error ? error.message : String(error)
  diagnostic(step + '：' + detail)
  if (error instanceof DockerError) return error.message
  if (/ENOSPC|no space left/i.test(detail)) return '磁盘空间不足，请清理空间后重试。'
  if (/EACCES|EPERM|EBUSY|access is denied/i.test(detail)) return '无法写入文件，请关闭占用文件的程序，并检查目录权限。'
  if (/fetch failed|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN/i.test(detail)) return '无法连接下载服务，请检查网络后重试。'
  if (/HTTP 404/.test(detail)) return step + '失败，未找到对应版本，请核对版本号。'
  return step + '失败，请重试。若问题仍然存在，请查看诊断日志 pack.log。'
}

async function runPack(config: PackConfig) {
  const started = performance.now()
  await mkdir(config.outputDir, { recursive: true })
  const docker = useDocker(config.packageType)
  const stagingDir = await mkdtemp(join(config.outputDir, '.dsh-')).catch(error => {
    if (docker) throw error
    return mkdtemp(join(tmpdir(), 'dsh-pack-'))
  })
  const stages: Record<string, number> = {
    materials: 5, 'extract-runtime': 25, assemble: 35, dependencies: 40, electron: 55,
    manifest: 70, compress: 75, save: 95, finish: 98
  }
  let phase = 'materials'
  const log = (message: string) => {
    diagnostic(message)
    emit({ phase, percent: stages[phase], message, level: 'info' })
  }
  const setPhase = (name: string) => { phase = name }
  let outputs: string[] | undefined
  try {
    const progress = (received: number, total?: number) =>
      emit({ phase, percent: stages[phase], level: 'info', message: '', download: { received, total } })
    if (docker) {
      outputs = await timed(log, 'Docker 方德打包', () =>
        buildInDocker(stagingDir, config, app.getAppPath(), log, diagnostic, setPhase, progress))
    } else {
      await prepareMaterials(stagingDir, config, log, setPhase, progress)
      phase = 'assemble'
      await timed(log, '组装应用模板', () => assembleApp(stagingDir, config, log, app.getAppPath()))
      phase = 'dependencies'
      outputs = await timed(log, '安装包构建进程', () => runBuilder(stagingDir, config, log, diagnostic, setPhase))
    }
  } catch (error) {
    return { ok: false, error: failureMessage(error, '打包') }
  } finally {
    if (outputs) phase = 'finish'
    await timed(log, '释放临时工作目录', () => rm(stagingDir, { recursive: true, force: true })
      .catch(error => diagnostic(String(error))))
    log('总耗时 ' + ((performance.now() - started) / 1000).toFixed(1) + ' 秒')
  }
  const message = '安装包已保存到 ' + outputs.join('、')
  diagnostic(message)
  emit({ phase, percent: 100, message, level: 'success' })
  return { ok: true }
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
      return await runPack(config)
    } catch (error) {
      return { ok: false, error: failureMessage(error, '准备打包') }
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
