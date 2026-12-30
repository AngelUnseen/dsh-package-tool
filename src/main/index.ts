import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DEFAULT_CONFIG, type AuthMethod, type PackConfig, type PackProgress } from '../shared/types'
import { AUTH_METHODS, VERSION_RE, validHttpBaseUrl, validProfile } from '../shared/constants'
import { DEFAULT_RELEASE, findRelease } from '../shared/releases'
import { prepareMaterials } from './pack/materials'
import { packProgress } from './pack/progress'
import { withCacheMaintenance } from './pack/cache-inventory'
import { manageCaches } from './pack/manage-caches'
import { timed } from './pack/cache'
import { assembleApp } from './pack/assemble'
import { buildInDocker, DockerError, useDocker } from './pack/docker'
import { runBuilder } from './pack/run-builder'
import { busyMessage } from './pack/build-lock'
import { appendFileSync } from 'node:fs'

const CONFIG_FILE = () => join(app.getPath('userData'), 'pack-config.json')

const LOG_FILE = () => join(app.getPath('userData'), 'pack.log')

let mainWindow: BrowserWindow | null = null
let packing = false
let managingCache = false

function diagnostic(message: string) {
  try {
    appendFileSync(LOG_FILE(), new Date().toISOString() + ' ' + message + '\n')
  } catch {
    // 日志目录不可写时仍允许报告原始错误。
  }
}

process.on('uncaughtExceptionMonitor', (error) => diagnostic(error.stack ?? error.message))
app.on('before-quit', () => diagnostic('工具退出，打包中=' + packing))

function emit(progress: PackProgress) {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
  mainWindow.webContents.send('pack:progress', progress)
}

// 只接收当前表单字段。旧配置缺失的新版本号沿用默认值，IPC 必填项缺失则交给校验提示。
function normalizeConfig(input: unknown, loading = false): PackConfig {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const config = { ...DEFAULT_CONFIG }
  for (const key of Object.keys(config) as (keyof PackConfig)[]) {
    const value = raw[key]
    if (key === 'compressionMode') {
      config[key] = value === 'fast' ? 'fast' : 'normal'
    } else if (key === 'packageType') {
      if (value === 'windows-exe' || value === 'fangde-deb') config[key] = value
    } else if (key === 'authMethod') {
      if (AUTH_METHODS.some((m) => m.id === value)) config.authMethod = value as AuthMethod
      else if (!loading) throw new Error('请选择有效的鉴权方式')
    } else if (key === 'sessionArchiveEnabled' || key === 'hideOfficialAccount') {
      // 打包开关；旧配置缺失或非法时沿用默认值。
      config[key] = typeof value === 'boolean' ? value : DEFAULT_CONFIG[key]
    } else if (typeof value === 'string') {
      (config as unknown as Record<string, string>)[key] = value.trim()
    } else if (!loading && key !== 'pnpmVersion' && key !== 'pythonVersion') {
      (config as unknown as Record<string, string>)[key] = ''
    }
  }
  // 运行时三件套由 dsh 版本注册表决定，忽略 IPC/旧配置里带上来的值，防止伪造或过期。
  const release = findRelease(config.dshVersion)
  if (release) {
    config.nodePackages = release.node
    config.pnpmVersion = release.pnpm
    config.pythonVersion = release.python
  } else if (loading) {
    // 旧配置引用了注册表里没有的版本时，整体回落到默认版本。
    config.dshVersion = DEFAULT_RELEASE.dshVersion
    config.nodePackages = DEFAULT_RELEASE.node
    config.pnpmVersion = DEFAULT_RELEASE.pnpm
    config.pythonVersion = DEFAULT_RELEASE.python
  }
  // 非加载场景下的非法版本留给 validate() 给出明确提示。
  // 旧配置迁移：只有 loginUrl/authUrl 时，从鉴权接口推导鉴权根地址。
  if (loading && !Object.hasOwn(raw, 'authBaseUrl')) {
    for (const legacy of [raw.authUrl, raw.loginUrl]) {
      if (typeof legacy !== 'string') continue
      try {
        const { origin } = new URL(legacy)
        if (!validHttpBaseUrl(origin)) continue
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
  if (!findRelease(config.dshVersion)) return '请选择有效的 dsh 版本'
  if (!config.authBaseUrl.trim()) return '请填写 DSHHub 地址'
  if (!AUTH_METHODS.some((m) => m.id === config.authMethod)) return '请选择有效的鉴权方式'
  if (config.npmRegistry && !validHttpBaseUrl(config.npmRegistry)) return '请填写有效的 HTTP(S) npm 仓库地址'
  if (!validProfile(config.profile)) return '请填写有效的 profile 目录名'
  if (!useDocker(config.packageType) && (config.packageType === 'windows-exe' ? 'win32' : 'linux') !== process.platform) {
    return config.packageType === 'windows-exe' ? '请在 Windows 上制作 Windows 安装包。' : '请在 Linux 或装有 Docker Desktop 的 Windows 上制作方德安装包。'
  }
  if (!config.outputDir.trim()) return '请选择输出目录'
  if (!validHttpBaseUrl(config.authBaseUrl)) return '请填写有效的 HTTP(S) DSHHub 地址'
  return null
}

function failureMessage(error: unknown, step: string): string {
  const detail = error instanceof Error ? error.message : String(error)
  diagnostic(step + '：' + (error instanceof Error ? error.stack ?? detail : detail))
  if (error instanceof DockerError) return error.message
  if (detail.includes(busyMessage)) return busyMessage
  if (/ENOSPC|no space left/i.test(detail)) return '磁盘空间不足，请清理空间后重试。'
  if (/EACCES|EPERM|EBUSY|access is denied/i.test(detail)) return '无法写入文件，请关闭占用文件的程序，并检查目录权限。'
  if (/fetch failed|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN/i.test(detail)) return '无法连接下载服务，请检查网络后重试。'
  if (/HTTP 404/.test(detail)) return step + '失败，未找到对应版本，请核对版本号。'
  return step + '失败，请重试或点击「查看详细日志」了解原因。'
}

async function runPack(config: PackConfig) {
  const started = performance.now()
  await mkdir(config.outputDir, { recursive: true })
  const docker = useDocker(config.packageType)
  const stagingDir = await mkdtemp(join(config.outputDir, '.dsh-')).catch(error => {
    if (docker) throw error
    return mkdtemp(join(tmpdir(), 'dsh-pack-'))
  })
  const setPhase = packProgress(emit)
  let outputs: string[] | undefined
  try {
    if (docker) {
      setPhase('docker')
      outputs = await timed(diagnostic, 'Docker 方德打包', () =>
        buildInDocker(stagingDir, config, app.getAppPath(), diagnostic, diagnostic, setPhase))
    } else {
      outputs = await withCacheMaintenance(diagnostic, async () => {
        await prepareMaterials(stagingDir, config, diagnostic, setPhase)
        setPhase('assemble')
        await timed(diagnostic, '组装应用模板', () => assembleApp(stagingDir, config, diagnostic, app.getAppPath()))
        setPhase('dependencies')
        return runBuilder(stagingDir, config, diagnostic, diagnostic, setPhase)
      })
    }
  } catch (error) {
    return { ok: false, error: failureMessage(error, '打包') }
  } finally {
    await timed(diagnostic, '释放临时工作目录', () => rm(stagingDir, { recursive: true, force: true })
      .catch(error => diagnostic(String(error))))
    diagnostic('总耗时 ' + ((performance.now() - started) / 1000).toFixed(1) + ' 秒')
  }
  const message = '安装包已保存到 ' + outputs.join('、')
  diagnostic(message)
  return { ok: true, message }
}

function registerIpc() {
  ipcMain.handle('log:open', async () => {
    try {
      await access(LOG_FILE())
      return await shell.openPath(LOG_FILE()) ? '无法打开日志，请检查系统的默认文本编辑器。' : ''
    } catch {
      return '还没有日志，请先开始打包。'
    }
  })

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

  ipcMain.handle('cache:manage', async (_event, selected: unknown) => {
    if (packing || managingCache) throw new Error('打包或缓存操作正在进行')
    if (!Array.isArray(selected) || !selected.every(id => typeof id === 'string')) throw new Error('缓存选项无效')
    managingCache = true
    try {
      return await manageCaches(selected)
    } finally {
      managingCache = false
    }
  })

  ipcMain.handle('pack:start', async (_event, input: unknown) => {
    if (managingCache) return { ok: false, error: '正在管理缓存，请稍后重试' }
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
