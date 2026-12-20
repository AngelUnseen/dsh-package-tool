const { app, BrowserWindow, Tray, Menu, session } = require('electron')
const { spawn } = require('node:child_process')
const netCore = require('node:net')
const path = require('node:path')
const fs = require('node:fs')

const packagedResources = process.resourcesPath
const config = require('./app-config.json')
const dataDir = path.join(app.getPath('appData'), 'dsh-offline', config.profile)
fs.mkdirSync(dataDir, { recursive: true })
app.setPath('userData', dataDir)
if (process.platform === 'win32') app.setAppUserModelId('com.internal.dsh.offline')
const resourcesDir = path.join(__dirname, 'dsh')
const runtime = path.join(packagedResources, 'runtime')
const primaryRuntime = path.join(runtime, 'primary-runtime')
const dependencies = path.join(primaryRuntime, 'dependencies')
const nodeDir = path.join(dependencies, 'node', 'bin')
// 与 DSH CLI 共用数据根目录。Electron 的企业登录 Cookie 和日志仍归本应用管理。
const home = require('node:os').homedir()
const configuredHome = process.env.DSH_HOME?.trim() || '~/.dsh'
const dshHome = path.resolve(configuredHome.replace(/^~(?=$|[\\/])/, () => home))
const legacyHome = path.join(dataDir, 'dsh-home')
const host = config.webHost || '127.0.0.1'
const port = Number(config.webPort || 3080)
const webUrl = `http://${host}:${port}`

const dshLauncher = path.join(runtime, 'cli', 'plugin-launcher.js')
let gate
let workspace
let tray
let background = false
let allowed = false
let checking = false
let warmup
let authSession
const statusFile = path.join(__dirname, 'index.html')
const statusUrl = require('node:url').pathToFileURL(statusFile).href
let webChild = null
let pluginChild = null
let stopping = false
let webError = ''
let workspaceUrl = ''
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function log(text) {
  try {
    fs.appendFileSync(path.join(dataDir, 'startup.log'), new Date().toISOString() + ' ' + String(text).replace(/([?&]token=)[^\s&]+/gi, '$1[hidden]').trim() + '\n')
  } catch { /* 日志写入失败不影响启动 */ }
}

async function showStatus(message, error = false, retry = false) {
  if (!gate || stopping) return
  await gate.loadFile(statusFile, {
    query: { message, error: error ? '1' : '0', retry: retry ? '1' : '0' }
  })
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  env.DSH_HOME = dshHome
  env.DSH_RESOURCES_DIR = resourcesDir
  // 使用 Electron 的 Node 模式读取 app.asar 内的 ESM 和原生模块。
  env.ELECTRON_RUN_AS_NODE = '1'
  delete env.ELECTRON_NO_ASAR
  env.NODE_OPTIONS = ''
  env.NODE_PATH = ''
  delete env.PYTHONHOME
  delete env.PYTHONPATH
  env.PYTHONNOUSERSITE = '1'
  env.DSH_PRIMARY_RUNTIME = primaryRuntime
  const pythonDir = path.join(dependencies, 'python', process.platform === 'win32' ? '' : 'bin')
  env.PYTHON = path.join(pythonDir, process.platform === 'win32' ? 'python.exe' : 'python3')
  env.PATH = [nodeDir, pythonDir, env.PATH || env.Path || ''].join(path.delimiter)
  if (process.platform === 'win32') env.Path = env.PATH
  return env
}

async function prepareProfile() {
  fs.mkdirSync(dshHome, { recursive: true })
  const profile = path.join(dshHome, 'profiles', config.profile)
  log('DSH profile 目录：' + profile)
  if (fs.existsSync(path.join(profile, 'package.json'))) return
  const previous = path.join(legacyHome, 'profiles', config.profile)
  if (!fs.existsSync(profile) && fs.existsSync(path.join(previous, 'package.json'))) {
    // 只迁移缺失的 profile，不把两个数据根中的凭据或数据库逐文件混合。
    const parent = path.dirname(profile)
    await fs.promises.mkdir(parent, { recursive: true })
    const staging = await fs.promises.mkdtemp(path.join(parent, '.offline-import-'))
    try {
      await fs.promises.cp(previous, staging, { recursive: true, verbatimSymlinks: true })
      await fs.promises.rename(staging, profile)
      log('已从旧版私有目录复制 profile，原目录保留：' + previous)
      return
    } catch (error) {
      await fs.promises.rm(staging, { recursive: true, force: true })
      throw error
    }
  }
  if (config.profile === 'web') return
  // --from-default-profile 会覆盖已有配置，仅用于首次创建。
  if (fs.existsSync(profile) && fs.readdirSync(profile).length) throw new Error('配置目录不完整，请检查 ' + profile)
  const { execFile } = require('node:child_process')
  await require('node:util').promisify(execFile)(process.execPath, [
    dshLauncher, '--profile', config.profile, '--from-default-profile', 'web', '--help'
  ], { cwd: dshHome, env: childEnv(), windowsHide: true, timeout: 60000 })
}

function startWeb() {
  const args = ['--profile', config.profile, '--no-open', '--host', host, '--port', String(port)]
  webChild = spawn(process.execPath, [dshLauncher, ...args], {
    cwd: dshHome,
    env: childEnv(),
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  // DSH 在 stdout 上发布当前进程的登录地址。裸端口没有本次会话的凭据。
  const lines = require('node:readline').createInterface({ input: webChild.stdout })
  lines.on('line', line => {
    if (!line.startsWith('dsh web: http')) return
    const address = line.slice('dsh web: '.length).trim()
    if (!URL.canParse(address)) return
    const url = new URL(address)
    if (url?.origin === webUrl && url.pathname === '/' && !url.username && !url.password) {
      workspaceUrl = url.href
    }
  })
  webChild.stderr?.on('data', (chunk) => log(chunk))
  webChild.on('error', error => { webError = error.message })
  webChild.on('close', code => {
    webChild = null
    if (!stopping) {
      webError ||= 'DSH 本地服务已退出，代码 ' + code
      log(webError)
      fatal(webError)
    }
  })
}

async function waitForWeb() {
  const deadline = Date.now() + 60000
  while (!stopping && Date.now() < deadline) {
    if (webError) throw new Error(webError)
    if (workspaceUrl) return
    await delay(250)
  }
  throw new Error('DSH 本地服务未就绪，请检查端口 ' + port + ' 和启动日志')
}

async function isLoggedIn() {
  const response = await authSession.fetch(config.authUrl, {
    credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000)
  }).catch(() => { throw new Error('无法连接企业鉴权服务，请检查内网连接后重试。') })
  await response.body?.cancel()
  if (response.status === 200) return true
  if (response.status === 401) return false
  throw new Error('企业鉴权未通过（HTTP ' + response.status + '），请确认访问权限或联系管理员。')
}

async function navigate(window, url, name) {
  let timer
  try {
    await Promise.race([
      window.loadURL(url),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('请求超时')), 20000) })
    ])
  } catch (error) {
    window.webContents.stop()
    throw new Error(name + '加载失败，请检查网络及地址 ' + new URL(url).origin + '（' + (error.code || '超时或无法访问') + '）')
  } finally {
    clearTimeout(timer)
  }
}

async function prewarm() {
  await new Promise((resolve, reject) => {
    const probe = netCore.createServer()
    probe.once('error', () => reject(new Error('本机端口 ' + port + ' 已占用，请关闭占用程序后重试')))
    probe.listen(port, host, () => probe.close(resolve))
  })
  await prepareProfile()
  if (stopping) return
  startWeb()
  await waitForWeb()
  if (stopping || webError) return
  await navigate(workspace, workspaceUrl, '本地工作台')
  log('本地工作台预热完成')
}

function fatal(message) {
  if (stopping) return
  allowed = false
  webError = message
  log(message)
  workspace?.hide()
  if (!background) gate.show()
  showStatus(message + '。请退出托盘应用后重新启动。', true).catch(log)
}

// 鉴权失败只更新登录窗口。所有重试共享同一个预热任务。
async function authorize() {
  if (checking || stopping || webError || allowed) return
  checking = true
  try {
    const status = showStatus('正在连接企业鉴权服务…')
    if (!background) gate.show()
    const [, authorized] = await Promise.all([status, isLoggedIn()])
    if (stopping || webError) return
    if (!authorized) {
      await navigate(gate, config.loginUrl, '企业登录页')
      while (!stopping && !webError) {
        await delay(1500)
        if (await isLoggedIn()) break
      }
    }
    if (stopping || webError) return
    await showStatus('鉴权已通过，正在准备本地工作台…')
    await warmup
    if (stopping || webError) return
    allowed = true
    gate.hide()
    if (!background) restore()
    if (!pluginChild) installPluginsIfNeeded().catch(error => log(error.message))
  } catch (error) {
    if (!stopping && !webError) {
      log(error.message)
      await showStatus(error.message, true, true)
    }
  } finally {
    checking = false
  }
}

function installPluginsIfNeeded() {
  const targets = String(config.pluginTargets || '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
  // 安装状态仅供离线启动器使用，不在共享根目录放置全局标记。
  const key = require('node:crypto').createHash('sha256').update(JSON.stringify([dshHome, targets])).digest('hex')
  const marker = path.join(dataDir, '.plugins-installed-' + key)
  if (targets.length === 0 || fs.existsSync(marker)) return Promise.resolve()

  const args = ['plugin', '--profile', config.profile, 'add', ...targets]
  return new Promise((resolve, reject) => {
    const child = pluginChild = spawn(process.execPath, [dshLauncher, ...args], {
      cwd: dshHome,
      env: childEnv(),
      windowsHide: true
    })
    let stderr = ''
    child.stdout?.on('data', (chunk) => log(chunk))
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString()
      log(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      pluginChild = null
      if (code === 0) {
        fs.writeFileSync(marker, new Date().toISOString(), 'utf-8')
        resolve()
      } else {
        reject(new Error(`插件安装失败（退出码 ${code}）：${stderr.slice(-500)}`))
      }
    })
  })
}

function killWeb() {
  pluginChild?.kill()
  if (!webChild || !webChild.pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(webChild.pid), '/T', '/F'], { windowsHide: true })
    killer.on('error', (error) => log(`终止 dsh web 失败：${error.message}`))
  } else {
    try {
      process.kill(-webChild.pid, 'SIGTERM')
    } catch (error) {
      log(`终止 dsh web 失败：${error.message}`)
    }
  }
  webChild = null
}

function restore() {
  if (stopping || !gate) return
  background = false
  const target = allowed ? workspace : gate
  if (allowed) workspace.setSkipTaskbar(false)
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  if (!allowed && !checking && !webError) authorize().catch(log)
}

function createWindows() {
  const options = {
    show: false,
    title: 'DeepSeek Harness',
    icon: path.join(packagedResources, process.platform === 'win32' ? 'icon.ico' : 'icon.png')
  }
  authSession = session.fromPartition('persist:enterprise')
  gate = new BrowserWindow({
    ...options, width: 960, height: 680,
    webPreferences: { session: authSession, sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  workspace = new BrowserWindow({
    ...options, width: 1200, height: 800, skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  // 企业页面与本地工作台分开存储 Cookie，登录窗口不允许导航至工作台。
  const isLocalService = url => {
    const target = new URL(url)
    return target.port === String(port) && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  }
  authSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: isLocalService(details.url) })
  })
  gate.webContents.on('will-navigate', (event, url) => {
    if (url === statusUrl + '?retry=now' && gate.webContents.getURL().startsWith(statusUrl + '?')) {
      event.preventDefault()
      authorize().catch(log)
    } else if (!/^https?:/.test(url) || isLocalService(url)) event.preventDefault()
  })
  workspace.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== webUrl) event.preventDefault()
  })
  workspace.on('show', () => {
    if (!allowed || background) workspace.hide()
  })
  for (const win of [gate, workspace]) {
    win.setMenu(null)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('close', event => {
      if (stopping) return
      event.preventDefault()
      background = true
      workspace.setSkipTaskbar(true)
      workspace.hide()
      gate.hide()
    })
    win.webContents.on('render-process-gone', (_, details) => {
      if (!stopping) fatal('页面异常退出 ' + details.reason)
    })
  }
}

function setupTray() {
  tray = new Tray(path.join(packagedResources, process.platform === 'win32' ? 'tray.ico' : 'icon.png'))
  tray.setToolTip('DeepSeek Harness')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 DeepSeek Harness', click: restore },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]))
  tray.on('click', restore)
}

// 同一配置可能由多个安装目录共用，卸载请求仅交给本目录的实例。
const uninstallRequest = process.argv.includes('--quit-for-uninstall')
if (!app.requestSingleInstanceLock({ uninstallRequest, executable: process.execPath }) || uninstallRequest) {
  app.quit()
} else {
  app.on('second-instance', (_event, _argv, _cwd, data) => {
    if (!data?.uninstallRequest) return restore()
    if (data.executable?.toLowerCase() === process.execPath.toLowerCase()) app.quit()
  })
  app.on('activate', restore)
  app.on('before-quit', () => {
    stopping = true
    tray?.destroy()
    killWeb()
  })
  app.whenReady().then(() => {
    createWindows()
    setupTray()
    warmup = prewarm().catch(error => fatal(error.message))
    authorize().catch(log)
  }).catch(error => {
    log(error.message)
    require('electron').dialog.showErrorBox('DeepSeek Harness 启动失败', error.message)
    app.quit()
  })
}
