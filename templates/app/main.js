const { app, BrowserWindow, net, session, dialog } = require('electron')
const { spawn } = require('node:child_process')
const netCore = require('node:net')
const path = require('node:path')
const fs = require('node:fs')

const packagedResources = process.resourcesPath || ''
const archiveName = process.platform === 'win32' ? 'resources.zip' : 'resources.tar.gz'
const archivePath = path.join(packagedResources, archiveName)
const extractedDir = path.join(app.getPath('userData'), 'dsh-resources')
const configPath = path.join(packagedResources, 'app-config.json')
const config = JSON.parse(fs.readFileSync(fs.existsSync(configPath) ? configPath : path.join(__dirname, 'app-config.json'), 'utf-8'))

const dshHome = path.join(app.getPath('userData'), 'dsh-home')
const host = config.webHost || '127.0.0.1'
const port = Number(config.webPort || 3080)
const webUrl = `http://${host}:${port}`

let resourcesDir = null
let mainWindow = null
let webChild = null
let stopping = false

function log(text) {
  process.stdout.write(`[dsh-app] ${String(text).trim()}\n`)
}

function tarCommand() {
  if (process.platform === 'win32') {
    const candidate = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  return 'tar'
}

/** 安装包只携带一个物料压缩包；首次启动解压到应用私有目录，避免安装器逐文件复制大二进制 */
function ensureResources() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(archivePath)) {
      resourcesDir = path.join(__dirname, 'resources')
      return resolve()
    }
    const marker = path.join(extractedDir, '.extracted')
    if (fs.existsSync(marker)) {
      resourcesDir = extractedDir
      return resolve()
    }
    log('首次启动：解压离线运行时（可能需要几十秒）…')
    fs.mkdirSync(extractedDir, { recursive: true })
    const child = spawn(tarCommand(), ['-xf', archivePath, '-C', extractedDir], { windowsHide: true })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`离线运行时解压失败（${code}）：${stderr.slice(-400)}`))
      fs.writeFileSync(marker, new Date().toISOString(), 'utf-8')
      resourcesDir = extractedDir
      resolve()
    })
  })
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  env.DSH_HOME = dshHome
  env.DSH_RESOURCES_DIR = resourcesDir
  env.NODE_OPTIONS = ''
  env.NODE_PATH = ''
  const binDir = process.platform === 'win32' ? resourcesDir : path.join(resourcesDir, 'runtime', 'bin')
  env.PATH = `${binDir}${path.delimiter}${env.PATH || env.Path || ''}`
  if (process.platform === 'win32') env.Path = env.PATH
  return env
}

function startWeb() {
  fs.mkdirSync(dshHome, { recursive: true })
  const nodeBinary = path.join(resourcesDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node')
  const dshBinary = path.join(resourcesDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const args = ['--profile', config.profile, '--no-open', '--host', host, '--port', String(port)]
  webChild = spawn(nodeBinary, [dshBinary, ...args], {
    cwd: dshHome,
    env: childEnv(),
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  webChild.stdout?.on('data', (chunk) => log(chunk))
  webChild.stderr?.on('data', (chunk) => log(chunk))
  webChild.on('error', (error) => log(`dsh web 启动失败：${error.message}`))
  webChild.on('close', (code) => {
    if (!stopping) log(`dsh web 退出，代码 ${code}`)
  })
}

function waitForPort() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 30000
    const attempt = () => {
      if (stopping) return reject(new Error('应用正在关闭'))
      if (Date.now() > deadline) return reject(new Error(`本机 dsh web 端口 ${port} 未在 30 秒内就绪`))
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        socket.destroy()
        if (ok) resolve()
        else setTimeout(attempt, 300)
      }
      const socket = netCore.createConnection({ host, port })
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      socket.setTimeout(1000, () => finish(false))
    }
    attempt()
  })
}

async function isLoggedIn() {
  const cookies = await session.defaultSession.cookies.get({ url: config.authUrl })
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  return new Promise((resolve) => {
    const request = net.request({
      url: config.authUrl,
      method: 'GET',
      headers: cookieHeader ? { Cookie: cookieHeader } : {},
      session: session.defaultSession
    })
    request.on('response', (response) => {
      response.on('data', () => {})
      response.on('end', () => resolve(response.statusCode >= 200 && response.statusCode < 300))
    })
    request.on('error', () => resolve(false))
    request.end()
  })
}

async function waitForLogin() {
  for (;;) {
    if (stopping) throw new Error('应用正在关闭')
    if (await isLoggedIn()) return
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
}

function installPluginsIfNeeded() {
  const targets = String(config.pluginTargets || '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
  const marker = path.join(dshHome, '.plugins-installed')
  if (targets.length === 0 || fs.existsSync(marker)) return Promise.resolve()

  const nodeBinary = path.join(resourcesDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node')
  const pluginLauncher = path.join(__dirname, 'plugin-launcher.js')
  const args = ['plugin', '--profile', config.profile, 'add', ...targets]
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBinary, [pluginLauncher, ...args], {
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

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.whenReady().then(async () => {
    mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      title: 'DSH 工作台',
      webPreferences: { contextIsolation: true, nodeIntegration: false }
    })
    mainWindow.setMenu(null)
    mainWindow.loadFile(path.join(__dirname, 'index.html'))
    mainWindow.on('closed', () => { mainWindow = null })

    try {
      await ensureResources()
      if (mainWindow) mainWindow.loadURL(config.loginUrl)
      startWeb()
      const plugins = installPluginsIfNeeded()
      await waitForLogin()
      await plugins
      await waitForPort()
      if (!stopping && mainWindow) mainWindow.loadURL(webUrl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`启动失败：${message}`)
      if (!stopping) dialog.showErrorBox('DSH 启动失败', message)
      killWeb()
      app.quit()
    }
  })

  app.on('before-quit', () => {
    stopping = true
    killWeb()
  })
  app.on('window-all-closed', () => {
    stopping = true
    killWeb()
    app.quit()
  })
}
