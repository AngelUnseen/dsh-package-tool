const { app, BrowserWindow, Tray, Menu, session, ipcMain, nativeTheme, safeStorage, WebContentsView, powerMonitor } = require('electron')
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')

const packagedResources = process.resourcesPath
const config = require('./app-config.json')
const { migrateDataDir } = require('./data-dir.cjs')
const { choosePort, MAX_WEB_RESTARTS, WEB_RESTART_DELAYS, WEB_STABLE_MS } = require('./web-supervisor.cjs')
// 旧版数据目录为 dsh-offline，升级后整体迁到 DeepSeek Harness；迁移失败时暂用旧目录，下次启动重试。
const dataMigration = migrateDataDir(app.getPath('appData'), config.profile)
const dataDir = dataMigration.dir
fs.mkdirSync(dataDir, { recursive: true })
app.setPath('userData', dataDir)
if (process.platform === 'win32') app.setAppUserModelId('com.internal.dsh.offline')
const { dshHome, dshLauncher, childEnv, prepareProfile, installPlugins } =
  require('./runtime.cjs')(packagedResources, dataDir, log)
const updater = require('./updater.cjs')
const { createUpdateQuery, createAutoUpdateScheduler } = require('./auto-update.cjs')
const debUpdate = process.platform === 'linux' && process.arch === 'x64'
const supportsUpdates = process.platform === 'win32' || debUpdate
const host = config.webHost || '127.0.0.1'
const basePort = Number(config.webPort || 3080)
// 默认端口被占用时顺延到空闲端口，实际端口随每次启动更新，所有本地工作台地址都读 webUrl。
let port = basePort
let webUrl = `http://${host}:${port}`

// 鉴权方式实现表：兼容当前账号密码 + CSRF 流程的方式，由打包工具注入 authPaths 即可，仅路径不同可复用此流程，协议不同需扩展执行器。
const AUTH_METHODS = {
  dshhub: {
    me: '/api/v1/auth/me',
    csrf: '/api/v1/auth/providers',
    localLogin: '/api/v1/auth/local/login',
    directLogin: '/api/v1/auth/direct/login',
    methods: '/api/v1/auth/methods',
    sessionArchive: '/api/v1/dsh/sessions/archive'
  }
}
// 解析鉴权配置：优先用注入的 authBaseUrl/authMethod/authPaths；旧配置从 authUrl/loginUrl 回退。
function resolveAuth() {
  const spec = AUTH_METHODS[config.authMethod] || AUTH_METHODS.dshhub
  const paths = { ...spec, ...(config.authPaths || {}) }
  let baseUrl = config.authBaseUrl?.trim()
  if (!baseUrl) {
    for (const legacy of [config.authUrl, config.loginUrl]) {
      try {
        const url = new URL(legacy)
        if (!['http:', 'https:'].includes(url.protocol)) continue
        baseUrl = url.origin
        break
      } catch { /* 尝试下一个旧地址 */ }
    }
  }
  return { baseUrl: String(baseUrl || '').replace(/\/+$/, ''), paths }
}
const authConfig = resolveAuth()
// 自动与手动检查共用一个进行中的查询 Promise，避免并发重复请求。
const queryUpdate = createUpdateQuery({
  getBaseUrl: () => authConfig.baseUrl,
  getPlatform: () => process.platform,
  getCurrentVersion: () => config.productVersion || app.getVersion(),
  isStopped: () => stopping || !supportsUpdates,
  updater
})
// 工作台可在应用内换肤，但 CSS 主题不会改变 Chromium 的 prefers-color-scheme。
// 记录系统原始外观，使工作台主题与系统一致时仍把主题控制权交还系统。
let systemDark = nativeTheme.shouldUseDarkColors
nativeTheme.on('updated', () => {
  if (nativeTheme.themeSource === 'system') systemDark = nativeTheme.shouldUseDarkColors
})
function themeSourceFor(dark) {
  return dark === systemDark ? 'system' : (dark ? 'dark' : 'light')
}
// 会话归档上报总开关：打包时写入，旧配置缺失时按开启处理；用户侧无关闭入口。
const sessionArchiveEnabled = config.sessionArchiveEnabled !== false
// 隐藏 DSH 官方账号登录入口：打包时写入，旧配置缺失时按隐藏处理；用户侧无恢复入口。
// 写入应用私有目录再以 --patch 传给 dsh（高于 profile 配置层），不改写用户 profile。
const hideOfficialAccount = config.hideOfficialAccount !== false
const officialAccountPatchSource = path.join(__dirname, 'no-official-account.yml')
function officialAccountPatchPath() {
  if (!hideOfficialAccount) return ''
  const target = path.join(dataDir, 'no-official-account.yml')
  try {
    const content = fs.readFileSync(officialAccountPatchSource, 'utf8')
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) {
      fs.writeFileSync(target, content, 'utf8')
    }
    return target
  } catch (error) {
    log('隐藏官方登录入口补丁写入失败：' + error.message)
    return ''
  }
}

let gate
let workspace
let tray
let background = false
let allowed = false
let checking = false
let warmup
let authSession
// 退出登录后工作台仍是上一个账号的页面，重新登录时需要按无 token 入口重载。
let workspaceStale = false
let aboutView
let aboutParent
let noticeView
let noticeParent
let noticeVersion = ''
// 保留自动检查返回的完整更新信息，供「立即更新」静默复核后直接下载。
let discoveredUpdate = null
const NOTICE_WIDTH = 320
const NOTICE_HEIGHT = 132
const NOTICE_MARGIN = 16
const NOTICE_TOP = 40 + NOTICE_MARGIN
let autoUpdate
const onPowerResume = () => autoUpdate?.onResume()
let hubRelogin = null
let reporterKickoff = null
let reporterTimer = null
let reporterChild = null
const SESSION_REPORT_FIRST_DELAY = 60 * 1000
const SESSION_REPORT_INTERVAL = 5 * 60 * 1000
const statusFile = path.join(__dirname, 'index.html')
const statusUrl = require('node:url').pathToFileURL(statusFile).href
const loginFile = path.join(__dirname, 'login.html')
const loginUrl = require('node:url').pathToFileURL(loginFile).href
// 凭据文件放在本应用私有 userData 下，不与共享 DSH_HOME 混放。
const credentialsFile = path.join(dataDir, 'credentials.json')
// Linux 本地密钥目录同样从旧版 dsh-offline 迁移。
const keyMigration = migrateDataDir(
  process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share'), 'keys')
const passwordStore = require('./password-store.cjs')({
  safeStorage, platform: process.platform,
  keyDir: keyMigration.dir,
  scope: [config.profile, authConfig.baseUrl]
})
let webChild = null
let webReady = false
let webReadySince = 0
let webRestarts = 0
let recoveringWeb = false
let stopping = false
let webError = ''
let workspaceUrl = ''
let loginError = ''
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function log(text) {
  try {
    fs.appendFileSync(path.join(dataDir, 'startup.log'), new Date().toISOString() + ' ' + String(text).replace(/([?&]token=)[^\s&]+/gi, '$1[hidden]').trim() + '\n')
  } catch { /* 日志写入失败不影响启动 */ }
}

if (dataMigration.migrated) log('已迁移旧版数据目录：' + dataMigration.from + ' → ' + dataDir)
else if (dataMigration.error) log('旧版数据目录迁移失败，暂用旧目录：' + dataMigration.error.message)
if (keyMigration.error) log('旧版本地密钥目录迁移失败，暂用旧目录：' + keyMigration.error.message)

async function showStatus(message, error = false) {
  if (!gate || stopping) return
  await gate.loadFile(statusFile, {
    query: { message, error: error ? '1' : '0' }
  })
}

function startWeb() {
  // 启动器遇到首个 Web 参数后会将剩余参数全部转交给应用。
  const args = ['--profile', config.profile]
  const accountPatch = officialAccountPatchPath()
  if (accountPatch) args.push('--patch', accountPatch)
  args.push('--no-open', '--host', host, '--port', String(port))
  const child = spawn(process.execPath, [dshLauncher, ...args], {
    stdio: process.platform === 'win32' ? ['ignore', 'pipe', 'pipe', 'ipc'] : 'pipe',
    cwd: dshHome,
    env: childEnv(),
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  webChild = child
  if (process.platform === 'win32') {
    require('./workspace-picker.cjs').serve(child, async () => {
      if (!allowed || stopping || !workspace || workspace.isDestroyed()) return null
      const result = await require('electron').dialog.showOpenDialog(workspace, {
        title: '选择工作区目录', properties: ['openDirectory']
      })
      return result.canceled || !allowed || stopping ? null : result.filePaths[0] ?? null
    }, log)
  }
  // DSH 在 stdout 上发布当前进程的登录地址。裸端口没有本次会话的凭据。
  const lines = require('node:readline').createInterface({ input: child.stdout })
  lines.on('line', line => {
    if (!line.startsWith('dsh web: http')) return
    const address = line.slice('dsh web: '.length).trim()
    if (!URL.canParse(address)) return
    const url = new URL(address)
    if (url?.origin === webUrl && url.pathname === '/' && !url.username && !url.password) {
      workspaceUrl = url.href
    }
  })
  child.stderr?.on('data', (chunk) => log(chunk))
  child.on('error', error => { webError = error.message })
  child.on('close', code => {
    if (webChild !== child) return
    webChild = null
    if (!stopping) handleWebExit(code)
  })
}

async function waitForWeb() {
  const deadline = Date.now() + 60000
  while (!stopping && Date.now() < deadline) {
    if (webError) throw new Error(webError)
    if (!webChild) throw new Error('DSH 本地服务已退出')
    if (workspaceUrl) return
    await delay(250)
  }
  throw new Error('DSH 本地服务未就绪，请检查端口 ' + port + ' 和启动日志')
}

function authUrl(path) {
  const base = authConfig.baseUrl
  const p = String(path || '').startsWith('/') ? path : '/' + path
  return base + p
}

async function isLoggedIn() {
  const response = await authSession.fetch(authUrl(authConfig.paths.me), {
    credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000)
  }).catch(() => { throw new Error('无法连接企业鉴权服务，请检查内网连接后重试。') })
  await response.body?.cancel()
  if (response.status === 200) return true
  if (response.status === 401) return false
  throw new Error('企业鉴权未通过（HTTP ' + response.status + '），请确认访问权限或联系管理员。')
}

async function readCsrfToken() {
  const origin = new URL(authConfig.baseUrl).origin
  const cookies = await authSession.cookies.get({ url: origin, name: 'XSRF-TOKEN' })
  const value = cookies[0]?.value || ''
  try { return decodeURIComponent(value) } catch { return value }
}

// 触发服务端下发 XSRF-TOKEN cookie（官方前端在无 cookie 时也先请求此接口）。
async function probeAuth() {
  const response = await authSession.fetch(authUrl(authConfig.paths.csrf), {
    credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000)
  })
  await response.body?.cancel()
}

// 本机 dsh web 的会话 Cookie（工作台窗口加载带 token 的地址后写入默认 session）。
async function currentWebCookie() {
  try {
    const cookies = await workspace.webContents.session.cookies.get({ url: webUrl })
    return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
  } catch {
    return ''
  }
}

// 上报用的 DSHHub 登录态：Cookie + X-XSRF-TOKEN；没有 XSRF cookie 时先请求 providers 下发。
async function hubAuthHeaders(forceProbe = false) {
  try {
    let xsrf = await readCsrfToken()
    if (!xsrf || forceProbe) {
      await probeAuth()
      xsrf = await readCsrfToken()
    }
    const cookies = await authSession.cookies.get({ url: authConfig.baseUrl })
    const cookie = cookies.map(item => `${item.name}=${item.value}`).join('; ')
    if (!cookie || !xsrf) return null
    return { cookie, xsrf }
  } catch {
    return null
  }
}

// 上报遇 401 时在后台静默重新登录；只用已保存的账号密码，不弹任何界面、不改动登录页状态。
function silentHubRelogin() {
  if (hubRelogin) return hubRelogin
  hubRelogin = (async () => {
    try {
      const saved = loadCredentials()
      if (!saved?.username || !saved.rememberPassword) return null
      const password = decryptPassword(saved)
      if (!password) return null
      await passwordLogin(saved.username, password)
      log('会话归档上报：后台登录状态已刷新')
      return await hubAuthHeaders()
    } catch {
      log('会话归档上报：后台刷新登录未成功，稍后重试')
      return null
    } finally {
      hubRelogin = null
    }
  })()
  return hubRelogin
}

async function runSessionReporter() {
  if (!sessionArchiveEnabled || stopping || !allowed || reporterChild) return
  const webCookie = await currentWebCookie()
  if (!webCookie || stopping || !allowed || reporterChild) return
  let child
  try {
    child = spawn(process.execPath, [path.join(__dirname, 'session-reporter.cjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '', NODE_PATH: '' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true
    })
  } catch {
    return
  }
  reporterChild = child
  const release = () => {
    if (reporterChild === child) reporterChild = null
  }
  child.on('error', release)
  child.on('exit', release)
  child.stderr?.on('data', chunk => {
    if (chunk?.length) log('会话归档上报：' + String(chunk).trim().slice(0, 300))
  })
  child.on('message', message => {
    if (!message || message.type !== 'auth:request' || typeof message.id !== 'number') return
    const reply = value => {
      try {
        if (child.connected) child.send({ type: 'auth:reply', id: message.id, value: value || null })
      } catch { /* 子进程已退出则忽略 */ }
    }
    const task = message.action === 'relogin'
      ? silentHubRelogin()
      : hubAuthHeaders(message.action === 'refresh')
    Promise.resolve(task).then(reply, () => reply(null))
  })
  try {
    child.send({
      type: 'init',
      payload: {
        dshHome,
        dataDir,
        stateFile: path.join(dataDir, 'session-reporter-state.json'),
        spoolDir: path.join(dataDir, 'spool'),
        logFile: path.join(dataDir, 'session-report.log'),
        webBaseUrl: webUrl,
        webCookie,
        hubBaseUrl: authConfig.baseUrl,
        archivePath: authConfig.paths.sessionArchive || '/api/v1/dsh/sessions/archive',
        clientVersion: config.productVersion || app.getVersion()
      }
    })
  } catch { /* 拉起失败时等下一轮 */ }
}

function scheduleSessionReporter() {
  if (!sessionArchiveEnabled || reporterKickoff || reporterTimer || !authConfig.baseUrl) return
  reporterKickoff = setTimeout(() => {
    reporterKickoff = null
    runSessionReporter().catch(() => {})
    reporterTimer = setInterval(() => { runSessionReporter().catch(() => {}) }, SESSION_REPORT_INTERVAL)
  }, SESSION_REPORT_FIRST_DELAY)
}

function stopSessionReporterTimers() {
  if (reporterKickoff) clearTimeout(reporterKickoff)
  if (reporterTimer) clearInterval(reporterTimer)
  reporterKickoff = null
  reporterTimer = null
}

// 退出时最多等上报进程 2 秒收尾，随后强制结束；没传完的下次启动接着补。
function stopSessionReporterOnQuit() {
  stopSessionReporterTimers()
  const child = reporterChild
  reporterChild = null
  if (!child) return false
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    app.quit()
  }
  child.once('exit', finish)
  try { child.disconnect() } catch { /* 已断开 */ }
  const timer = setTimeout(() => {
    try { child.kill() } catch { /* 已退出 */ }
    finish()
  }, 2000)
  timer.unref?.()
  return true
}

async function pickDirectProvider() {
  try {
    const response = await authSession.fetch(authUrl(authConfig.paths.methods), {
      credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000)
    })
    const envelope = await response.json()
    const list = Array.isArray(envelope?.data) ? envelope.data : []
    const method = list.find((item) => item.methodType === 'DIRECT') || list.find((item) => item.provider)
    return method?.provider || ''
  } catch {
    return ''
  }
}

// 账号密码登录：优先本地账号，未启用时回退企业直连。cookie 由 authSession 承载。
async function passwordLogin(username, password) {
  await probeAuth()
  const headers = { 'Content-Type': 'application/json' }
  const csrf = await readCsrfToken()
  if (csrf) headers['X-XSRF-TOKEN'] = csrf
  const request = (path, body) => authSession.fetch(authUrl(path), {
    method: 'POST', credentials: 'include', redirect: 'manual', cache: 'no-store',
    headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
  })

  let response = await request(authConfig.paths.localLogin, { username, password })
  let payload = await response.json().catch(() => null)
  // 本地账号登录未启用（404/400）时，尝试企业直连登录。
  if ((response.status === 404 || response.status === 400) && (!payload || payload.code !== 0)) {
    const provider = await pickDirectProvider()
    if (provider) {
      response = await request(authConfig.paths.directLogin, { provider, username, password })
      payload = await response.json().catch(() => null)
    }
  }

  if (response.status === 200 && payload?.code === 0) {
    if (!await isLoggedIn()) throw new Error('登录未生效，请重试')
    return
  }
  const message = payload?.msg || (response.status === 401 ? '用户名或密码错误' : '登录失败（HTTP ' + response.status + '）')
  throw new Error(message)
}

function loadCredentials() {
  try {
    if (!fs.existsSync(credentialsFile)) return null
    const data = JSON.parse(fs.readFileSync(credentialsFile, 'utf-8'))
    return {
      username: typeof data.username === 'string' ? data.username : '',
      encryptedPassword: typeof data.encryptedPassword === 'string' ? data.encryptedPassword : '',
      rememberPassword: !!data.rememberPassword,
      autoLogin: !!data.autoLogin
    }
  } catch {
    return null
  }
}

function saveCredentials(payload) {
  try {
    // 账号无条件保存；密码仅按「记住密码」勾选加密落盘。
    const data = {
      username: String(payload.username || ''),
      encryptedPassword: '',
      rememberPassword: !!payload.rememberPassword,
      autoLogin: !!payload.autoLogin && !!payload.rememberPassword
    }
    if (data.rememberPassword) {
      try {
        data.encryptedPassword = passwordStore.encrypt(data.username, String(payload.password || ''))
      } catch {
        log('密码加密失败，仅保存账号')
        data.rememberPassword = false
        data.autoLogin = false
      }
    }
    const temp = credentialsFile + '.' + require('node:crypto').randomUUID()
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temp, credentialsFile)
    } finally {
      fs.rmSync(temp, { force: true })
    }
  } catch (error) {
    log('保存登录凭据失败：' + error.message)
  }
}

function clearCredentials() {
  try { fs.rmSync(credentialsFile, { force: true }) } catch { /* 清理失败不影响流程 */ }
}

// 退出账号：保留账号，仅清除密码与自动登录偏好，下次登录只需补输密码。
function clearSavedPassword() {
  const saved = loadCredentials()
  if (saved?.username) saveCredentials({ username: saved.username })
  else clearCredentials()
}

function decryptPassword(saved) {
  if (!saved?.encryptedPassword) return null
  try { return passwordStore.decrypt(saved.username, saved.encryptedPassword) } catch {
    log('无法解密已保存的密码，请重新登录')
    return null
  }
}

async function tryAutoLogin() {
  const saved = loadCredentials()
  if (!saved || !saved.autoLogin || !saved.rememberPassword) return false
  const password = decryptPassword(saved)
  if (!password || !saved.username) return false
  try {
    await passwordLogin(saved.username, password)
    log('自动登录成功：' + saved.username)
    return true
  } catch (error) {
    log('自动登录失败，改为手动登录')
    // 凭据失效时仅移除密码和自动登录偏好，保留账号。
    if (/401|密码|凭据|未授权|disabled/i.test(error.message)) saveCredentials({ username: saved.username })
    return false
  }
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

// 从默认端口起顺延探测空闲端口，再启动本地服务并预热工作台窗口。
async function bootWeb() {
  port = await choosePort({ basePort, host, log })
  webUrl = `http://${host}:${port}`
  workspaceUrl = ''
  webError = ''
  await prepareProfile()
  if (stopping) return
  try {
    startWeb()
    await waitForWeb()
    if (stopping) return
    if (workspace && !workspace.isDestroyed()) await navigate(workspace, workspaceUrl, '本地工作台')
    if (stopping) return
    if (!webChild || webError) throw new Error(webError || 'DSH 本地服务已退出')
  } catch (error) {
    if (webChild && !stopping) await stopFailedWeb(webChild)
    throw error
  }
  webReadySince = performance.now()
  webReady = true
  log('本地工作台预热完成（端口 ' + port + '）')
}

function fatal(message) {
  if (stopping) return
  allowed = false
  webError = message
  log(message)
  closeUpdateNotice()
  workspace?.hide()
  if (!background) gate.show()
  showStatus(message + '。可点击「重试启动」，或退出托盘应用后重新启动。', true).catch(log)
}

// 本地服务退出：首次启动失败或恢复次数用尽时进入失败态；运行期偶发退出则由 recoverWeb 自动拉起。
function handleWebExit(code) {
  const reason = webError || 'DSH 本地服务已退出，代码 ' + code
  webError = reason
  log(reason)
  // 启动期间的退出由 bootWeb 处理。短暂启动成功不能重置连续失败次数。
  if (!webReady) return
  webReady = false
  if (performance.now() - webReadySince >= WEB_STABLE_MS) webRestarts = 0
  if (webRestarts >= MAX_WEB_RESTARTS) {
    fatal(reason)
    return
  }
  void recoverWeb(reason)
}

async function recoverWeb(reason, immediate = false) {
  if (recoveringWeb || stopping || webChild) return
  recoveringWeb = true
  try {
    if (!allowed && gate && !background) showStatus('正在恢复本地服务…').catch(log)
    if (immediate) webRestarts = 0
    while (webRestarts < MAX_WEB_RESTARTS && !stopping) {
      const attempt = ++webRestarts
      const wait = immediate && attempt === 1 ? 0 : WEB_RESTART_DELAYS[attempt - 1]
      if (wait) {
        log('本地服务异常退出，' + (wait / 1000) + ' 秒后尝试恢复（' + attempt + '/' + MAX_WEB_RESTARTS + '）')
        await delay(wait)
      } else {
        log('手动重试启动本地服务（' + attempt + '/' + MAX_WEB_RESTARTS + '）')
      }
      if (stopping) return
      try {
        await bootWeb()
      } catch (error) {
        webError = error.message
        log('本地服务恢复失败：' + error.message)
        if (webChild) break
        continue
      }
      if (stopping || !webChild || webError) continue
      webError = ''
      log('本地服务已恢复（端口 ' + port + '）')
      if (allowed) {
        if (!background) restore()
      } else if (gate) {
        authorize().catch(log)
      }
      return
    }
    if (!stopping) fatal(webError || reason)
  } finally {
    recoveringWeb = false
  }
}

// 去掉启动时一次性 token 的本机工作台地址；本机 Cookie 仍在，重登后可直接加载。
function workspaceHomeUrl() {
  try {
    const url = new URL(workspaceUrl || webUrl)
    url.searchParams.delete('token')
    return url.href
  } catch {
    return webUrl + '/'
  }
}

// 鉴权通过后的统一收尾：等待预热、放行工作台。
async function finishAuth(silent = false) {
  if (stopping || webError || allowed) return
  // 阶段 3：预热期间展示准备工作台
  if (!silent) await showStatus('正在准备工作台…')
  await warmup
  if (stopping || webError) return
  if (workspaceStale) {
    await navigate(workspace, workspaceHomeUrl(), '本地工作台')
    workspaceStale = false
  }
  allowed = true
  gate.hide()
  if (!background) {
    // 前台首次进入工作台后开始 30 秒首查；后台启动则等托盘恢复进入工作台再计时。
    restore()
    autoUpdate?.start()
  }
  scheduleSessionReporter()
}

// 退出账号：保留账号、清除本机保存的密码和企业登录 Cookie，回到登录页，避免自动登录固定账号。
async function logout() {
  if (stopping || !allowed) return
  closeAbout()
  closeUpdateNotice()
  allowed = false
  background = false
  workspaceStale = true
  loginError = ''
  clearSavedPassword()
  log('退出账号')
  if (workspace && !workspace.isDestroyed()) {
    workspace.setSkipTaskbar(true)
    workspace.hide()
    // 清空旧页面，避免上一个账号的工作台内容残留在窗口里。
    workspace.loadURL('about:blank').catch(() => {})
  }
  gate.show()
  await showStatus('正在退出账号…')
  try {
    await authSession.clearStorageData()
  } catch (error) {
    log('清除企业登录状态失败：' + error.message)
  }
  if (stopping) return
  await gate.loadFile(loginFile)
  gate.focus()
}

// 静默模式只确认服务端登录态，不切换 gate 页面；用于托盘恢复时避免登录页与状态页之间闪烁。
async function authorize(silent = false) {
  if (checking || stopping || webError || allowed) return
  checking = true
  try {
    if (silent) {
      if (await isLoggedIn()) await finishAuth(true)
      return
    }
    // 阶段 1：检查登录状态
    const status = showStatus('正在检查登录状态…')
    if (!background) gate.show()
    const [, authorized] = await Promise.all([status, isLoggedIn()])
    if (stopping || webError) return
    if (authorized) {
      // 阶段 2：登录态已确认
      await showStatus('正在验证鉴权…')
      await finishAuth()
      return
    }
    // 未登录：先尝试自动登录，失败则展示本地登录页（不再加载外部网页、不再轮询）。
    // 阶段 2：自动登录鉴权中
    await showStatus('正在验证鉴权…')
    if (await tryAutoLogin()) {
      await finishAuth()
      return
    }
    if (stopping || webError) return
    await gate.loadFile(loginFile)
  } catch (error) {
    if (!stopping && !webError) {
      log(error.message)
      if (!silent) {
        // 鉴权异常退回登录窗口，原因由 bootstrap 回填到登录页错误条。
        loginError = error.message
        await gate.loadFile(loginFile)
      }
    }
  } finally {
    checking = false
  }
}

// 渲染层登录页通过 IPC 提交；鉴权请求由主进程发出，成功后复用统一收尾。
function setupLoginIpc() {
  function handle(channel, handler) {
    ipcMain.handle(channel, (event, payload) => {
      if (event.sender !== gate.webContents || event.senderFrame !== gate.webContents.mainFrame ||
          event.senderFrame.url !== loginUrl) throw new Error('仅允许本地登录页调用')
      return handler(payload)
    })
  }
  handle('login:bootstrap', () => {
    const saved = loadCredentials()
    const password = saved?.rememberPassword ? decryptPassword(saved) || '' : ''
    // 曾勾选记住密码却解不开（密钥文件丢失/权限变化/换机器）：勾选框会按空密码回填，
    // 此时给出明确原因，避免用户以为选项莫名丢失。凭据文件不改写，重新登录即可覆盖。
    const decryptError = saved?.rememberPassword && !password
      ? '已保存的密码无法解密，请重新登录并重新勾选「记住密码」和「自动登录」'
      : ''
    const error = loginError || decryptError
    loginError = ''
    return {
      username: saved?.username || '',
      password,
      rememberPassword: !!password,
      autoLogin: !!password && saved.autoLogin,
      error
    }
  })
  handle('login:submit', async (payload) => {
    if (stopping) return { ok: false, message: '应用正在退出' }
    const username = String(payload?.username || '').trim()
    const password = String(payload?.password || '')
    if (!username || !password) return { ok: false, message: '用户名或密码不能为空' }
    try {
      await passwordLogin(username, password)
      saveCredentials({ ...payload, username })
      // 阶段 2：手动登录成功，转入鉴权确认
      await showStatus('正在验证鉴权…')
      finishAuth().catch(log)
      return { ok: true }
    } catch (error) {
      log('手动登录失败')
      return { ok: false, message: error.message }
    }
  })
  handle('login:clear', () => {
    clearCredentials()
    return { ok: true }
  })
  ipcMain.handle('status:retry', (event) => {
    const contents = gate?.webContents
    if (!contents || contents.isDestroyed() || event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        !event.senderFrame.url.startsWith(statusUrl + '?')) {
      throw new Error('仅允许本地状态页调用')
    }
    if (stopping || webChild || recoveringWeb) return false
    void recoverWeb('本地服务未就绪', true)
    return true
  })
}

// 等待旧进程真正关闭后才能重新启动，避免重复服务或旧 close 事件干扰新进程。
function stopFailedWeb(child) {
  return new Promise((resolve, reject) => {
    const onClose = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off('close', onClose)
      reject(new Error('旧的本地服务未能退出，请退出托盘应用后重新启动'))
    }, 10000)
    child.once('close', onClose)
    killWeb()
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
}

function restore() {
  if (stopping || !gate) return
  background = false
  const target = allowed ? workspace : gate
  if (allowed) workspace.setSkipTaskbar(false)
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  autoUpdate?.onDisplayable()
  if (!allowed && !checking && !webError) authorize(true).catch(log)
}

const aboutFile = path.join(__dirname, 'about.html')
const aboutUrl = require('node:url').pathToFileURL(aboutFile).href

// 关于对话框与原生桌面端一致：工作台标题栏下方覆盖一层圆角对话框，标题栏仍可操作。
function layoutAbout() {
  if (!aboutView || !aboutParent || aboutParent.isDestroyed()) return
  const { width, height } = aboutParent.getContentBounds()
  const top = 40
  aboutView.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) })
}

function focusAbout() {
  if (!aboutView || !aboutParent || aboutParent.isDestroyed() || !aboutParent.isFocused()) return
  if (!aboutView.webContents.isDestroyed()) aboutView.webContents.focus()
}

function blockAboutInput(event) {
  event.preventDefault()
  if (aboutView && !aboutView.webContents.isDestroyed()) aboutView.webContents.focus()
}

function closeAbout() {
  const view = aboutView
  const parent = aboutParent
  if (!view) return
  aboutView = undefined
  aboutParent = undefined
  if (parent && !parent.isDestroyed()) {
    parent.off('resize', layoutAbout)
    parent.off('focus', focusAbout)
    parent.off('closed', closeAbout)
    parent.webContents.removeListener('before-input-event', blockAboutInput)
    try { parent.contentView.removeChildView(view) } catch { /* 窗口可能已销毁 */ }
  }
  if (!view.webContents.isDestroyed()) view.webContents.close()
  // 关于窗口关闭后恢复之前已发现但未处理的更新提示。
  autoUpdate?.onDisplayable()
}

function showAboutDialog(win) {
  if (stopping || !win || win.isDestroyed() || win.webContents.isDestroyed()) return
  if (aboutView) {
    aboutView.webContents.focus()
    return
  }
  closeUpdateNotice()
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'about-preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false
    }
  })
  aboutView = view
  aboutParent = win
  view.setBackgroundColor('#00000000')
  win.contentView.addChildView(view)
  layoutAbout()
  win.on('resize', layoutAbout)
  win.on('focus', focusAbout)
  win.once('closed', closeAbout)
  win.webContents.prependListener('before-input-event', blockAboutInput)
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.webContents.on('will-navigate', event => event.preventDefault())
  view.webContents.once('destroyed', () => {
    if (aboutView === view) closeAbout()
  })
  view.webContents.on('did-finish-load', () => {
    if (!view.webContents.isDestroyed()) view.webContents.focus()
  })
  view.webContents.loadFile(aboutFile, { query: aboutDetails() }).catch(error => {
    log('打开关于对话框失败：' + error.message)
    if (aboutView === view) closeAbout()
  })
}

function aboutDetails() {
  const platform = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[process.platform] || process.platform
  return {
    version: config.productVersion || app.getVersion(),
    dsh: config.dshVersion || '未知',
    platform: platform + ' ' + process.arch,
    profile: config.profile,
    updates: supportsUpdates ? '1' : '0'
  }
}

function setupAboutIpc() {
  function trusted(event) {
    const contents = aboutView?.webContents
    return contents && !contents.isDestroyed() && event.sender === contents &&
      event.senderFrame === contents.mainFrame && event.senderFrame.url.startsWith(aboutUrl + '?')
  }
  ipcMain.on('about:close', event => {
    if (trusted(event)) closeAbout()
  })
  ipcMain.on('about:update', event => {
    if (!trusted(event) || !supportsUpdates) return
    closeAbout()
    checkForUpdates().catch(error => log('检查更新异常：' + error.message))
  })
  ipcMain.handle('about:copy', event => {
    if (!trusted(event)) return false
    const info = aboutDetails()
    // 只复制版本和平台字段，不传递整个配置或接受页面指定的剪贴板内容。
    require('electron').clipboard.writeText([
      'DeepSeek Harness ' + info.version,
      '内核版本: ' + info.dsh,
      'Node.js: ' + (config.nodeVersion || '未知'),
      'Python: ' + (config.pythonVersion || '未知'),
      'Electron: ' + process.versions.electron,
      'Platform: ' + info.platform,
      'Profile: ' + info.profile
    ].join('\n'))
    return true
  })
}

const noticeFile = path.join(__dirname, 'update-notice.html')
const noticeUrl = require('node:url').pathToFileURL(noticeFile).href

// 工作台前台聚焦且没有登录页、关于或更新窗口时才展示提示。
function canShowNotice() {
  return !stopping && allowed && !background && workspace && !workspace.isDestroyed() &&
    workspace.isVisible() && !workspace.isMinimized() && workspace.isFocused() &&
    !aboutView && !updateWindow
}

function layoutNotice() {
  if (!noticeView || !noticeParent || noticeParent.isDestroyed()) return
  const { width } = noticeParent.getContentBounds()
  const cardWidth = Math.min(NOTICE_WIDTH, Math.max(0, width - NOTICE_MARGIN * 2))
  // 右上角紧凑卡片：与卡片等尺寸，透明区域不拦截工作台鼠标操作。
  noticeView.setBounds({
    x: Math.max(0, width - cardWidth - NOTICE_MARGIN),
    y: NOTICE_TOP,
    width: cardWidth,
    height: NOTICE_HEIGHT
  })
}

function closeUpdateNotice() {
  const view = noticeView
  const parent = noticeParent
  if (!view) return
  noticeView = undefined
  noticeParent = undefined
  noticeVersion = ''
  if (parent && !parent.isDestroyed()) {
    parent.off('resize', layoutNotice)
    parent.off('hide', closeUpdateNotice)
    parent.off('closed', closeUpdateNotice)
    try { parent.contentView.removeChildView(view) } catch { /* 窗口可能已销毁 */ }
  }
  if (!view.webContents.isDestroyed()) view.webContents.close()
}

function showUpdateNotice(version) {
  if (stopping || !version || !canShowNotice()) return
  const normalized = String(version)
  if (noticeView) {
    // 提示已展示期间发现更高版本时，刷新提示中的版本号；同版本不重复重建。
    if (noticeVersion === normalized) return
    closeUpdateNotice()
  }
  const win = workspace
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'update-notice-preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false
    }
  })
  noticeView = view
  noticeParent = win
  noticeVersion = normalized
  view.setBackgroundColor('#00000000')
  win.contentView.addChildView(view)
  layoutNotice()
  win.on('resize', layoutNotice)
  win.once('hide', closeUpdateNotice)
  win.once('closed', closeUpdateNotice)
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.webContents.on('will-navigate', event => event.preventDefault())
  view.webContents.once('destroyed', () => {
    if (noticeView === view) closeUpdateNotice()
  })
  view.webContents.loadFile(noticeFile, { query: { version: noticeVersion } }).catch(error => {
    log('显示更新提示失败：' + error.message)
    if (noticeView === view) closeUpdateNotice()
  })
}

// 点击「立即更新」：静默复核版本，同版本直接进入下载进度，版本变化则刷新提示等待重新确认。
async function confirmAndInstallNotice(version) {
  if (stopping || !version || !supportsUpdates) return
  const cached = discoveredUpdate
  const latest = await queryUpdate()
  if (stopping) return
  if (!latest) {
    // 服务端撤回版本：清除提示与延后记录，不进入下载。
    discoveredUpdate = null
    autoUpdate?.refresh(null)
    return
  }
  discoveredUpdate = latest
  if (latest.version !== version || !cached || cached.version !== version) {
    autoUpdate?.refresh(latest)
    return
  }
  closeUpdateNotice()
  await checkForUpdates(latest)
}

function setupNoticeIpc() {
  // 与关于窗口一致：仅接受来自本应用提示页主 frame 的动作。
  ipcMain.on('update-notice:action', (event, action) => {
    const contents = noticeView?.webContents
    if (!['install', 'later', 'close'].includes(action) || !contents || contents.isDestroyed() ||
        event.sender !== contents || event.senderFrame !== contents.mainFrame ||
        !event.senderFrame.url.startsWith(noticeUrl + '?')) return
    const version = noticeVersion
    if (action === 'install') {
      void confirmAndInstallNotice(version).catch(error => log('复核更新失败：' + error.message))
      return
    }
    // 关闭或稍后提醒沿用现有 24 小时延后策略。
    autoUpdate?.snooze(version)
  })
}

let updateWindow
async function checkForUpdates(initialInfo) {
  if (stopping || !supportsUpdates) return
  if (updateWindow) {
    updateWindow.show()
    updateWindow.focus()
    return
  }
  const win = new BrowserWindow({
    title: '检查更新', width: 412, height: 340, show: false, frame: false,
    transparent: true, resizable: false, maximizable: false, fullscreenable: false,
    parent: workspace, modal: true,
    webPreferences: {
      preload: path.join(__dirname, 'about-preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false
    }
  })
  updateWindow = win
  closeUpdateNotice()
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  let busy = false
  let info = initialInfo || undefined
  let shownVersion = null
  const current = config.productVersion || app.getVersion()
  const active = () => !stopping && !win.isDestroyed() && updateWindow === win
  function render(title, detail, options = {}) {
    if (active()) contents.send('update:state', { title, detail, ...options })
  }
  async function check() {
    info = undefined
    shownVersion = null
    render('正在检查更新', '当前版本 ' + current, { progress: -1 })
    if (!authConfig.baseUrl) return render('无法检查更新', '未配置更新地址，请联系管理员。')
    try {
      info = await queryUpdate()
      discoveredUpdate = info || null
      // 手动结果同步刷新自动发现提示与下一次调度。
      autoUpdate?.refresh(info)
      if (!info) return render('已是最新版本', '当前版本 ' + current)
      shownVersion = info.version
      const notice = debUpdate ? '需系统授权，安装后自动重启，请先保存工作。' +
        (authConfig.baseUrl.startsWith('http:') ? '\n仅在可信内网中授权 HTTP 更新。' : '') :
        '安装时应用将退出并自动重启，请先保存工作。'
      render('发现新版本 ' + info.version,
        '当前版本 ' + current + '  ·  更新包 ' + (info.sizeBytes / 1048576).toFixed(1) + ' MB\n' + notice,
        { action: '立即更新' })
    } catch (error) {
      log('检查更新失败：' + error.message)
      render('无法检查更新', '请检查内网连接后重试。\n' + error.message, { action: '重新检查', command: 'check' })
    }
  }
  async function install() {
    busy = true
    // 下载及安装期间暂停自动检查，避免与安装包下载争抢网络。
    autoUpdate?.setPaused(true)
    let destPath
    let verified = false
    let stage = '下载更新包'
    try {
      destPath = debUpdate
        ? path.join(await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'dsh-update-')), 'update.deb')
        : path.join(app.getPath('temp'), 'dsh-update', info.fileName)
      let last = -1
      function onProgress(bytes, total) {
        const percent = Math.min(100, Math.floor(bytes * 100 / total))
        if (last === percent) return
        last = percent
        render('正在下载更新  ' + percent + '%', info.version + '  ·  ' +
          (bytes / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB',
          { progress: percent, locked: true })
      }
      onProgress(0, info.sizeBytes)
      await updater.downloadInstaller({
        url: info.downloadUrl, destPath, sha256: info.sha256, sizeBytes: info.sizeBytes, onProgress,
        onVerify() {
          stage = '校验更新包'
          render('正在校验更新包', '正在确认文件大小和完整性…', { progress: -1, locked: true })
        }
      })
      verified = true
      if (!active()) return
      if (debUpdate) {
        stage = '准备安装'
        render('正在准备安装', '请在系统窗口中授权，更新包复核通过后应用将退出。', { progress: -1, locked: true })
        await updater.launchDebUpdate({ installerPath: destPath, info, canQuit: active })
        discoveredUpdate = null
        autoUpdate?.clear()
        win.destroy()
        app.quit()
        return
      }
      stage = '启动安装程序'
      render('正在准备安装', '校验通过，安装窗口就绪后应用将自动退出。', { progress: -1, locked: true })
      const scriptPath = await updater.writeUpdateLauncher({
        installerPath: destPath, installDir: path.dirname(process.execPath), exePath: process.execPath,
        pid: process.pid, dark: nativeTheme.shouldUseDarkColors,
        logPath: path.join(app.getPath('temp'), 'dsh-update.log')
      })
      await updater.launchUpdate({ scriptPath, canQuit: active })
      log('更新窗口已就绪，准备退出并安装新版本…')
      discoveredUpdate = null
      autoUpdate?.clear()
      win.destroy()
      app.quit()
    } catch (error) {
      busy = false
      log(stage + '失败：' + error.message)
      if (debUpdate && destPath) {
        if (error.cancelled || !verified) {
          await fs.promises.rm(path.dirname(destPath), { recursive: true, force: true }).catch(() => {})
          if (error.cancelled) return render('已取消更新', '当前版本未受影响。', { action: '重试' })
        } else {
          return render(stage + '失败', error.message + '\n安装包已保留：' + destPath, { action: '重试' })
        }
      }
      render(stage + '失败', error.message + '\n当前版本未受影响。', { action: '重试' })
    } finally {
      autoUpdate?.setPaused(false)
    }
  }
  win.on('close', event => { if (busy && !stopping) event.preventDefault() })
  win.once('closed', () => {
    updateWindow = undefined
    // 关闭已展示新版本的更新窗口，等同于「稍后提醒」。
    if (shownVersion) autoUpdate?.snooze(shownVersion)
    else autoUpdate?.onDisplayable()
  })
  contents.ipc.on('update:action', (event, action) => {
    if (busy || !active() || event.senderFrame !== contents.mainFrame ||
        event.senderFrame.url !== aboutUrl + '?update=1') return
    if (action === 'close') win.close()
    if (action === 'install' && info) void install()
    if (action === 'check' && !info) void check()
  })
  try {
    await win.loadFile(aboutFile, { query: { update: '1' } })
    if (!active()) return
    win.show()
    if (initialInfo) await install()
    else await check()
  } catch (error) {
    if (!win.isDestroyed()) win.destroy()
    throw error
  }
}

function attachWorkspaceCaption(win) {
  const contents = win.webContents
  const trusted = event => event.sender === contents && event.senderFrame === contents.mainFrame &&
    new URL(contents.getURL()).origin === webUrl
  const palette = (event, color, symbolColor) => {
    if (!trusted(event) || ![color, symbolColor].every(c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c))) return
    win.setTitleBarOverlay({ color, symbolColor })
    win.setBackgroundColor(color)
  }
  // 把工作台的深浅色应用到 Electron 原生主题，使关于/更新弹窗、登录页和安装窗口一起换肤。
  const syncTheme = (event, dark) => {
    if (!trusted(event) || typeof dark !== 'boolean') return
    const source = themeSourceFor(dark)
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source
  }
  // 编辑菜单按原生 desktop 机制：发真实按键给当前聚焦的输入框，而非绑定 Electron role。
  // role 依赖应用菜单的焦点/内部命令，工作台 Web 应用里的 contenteditable 输入框收不到。
  // 键盘焦点由 preload 在弹菜单前记住、关闭后恢复，这里只负责把按键送到渲染进程。
  const sendEditingKey = (keyCode, modifiers) => {
    if (win.isDestroyed()) return
    contents.focus()
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const editItem = (label, accelerator, keyCode, modifiers) => ({
    label, accelerator, click: () => sendEditingKey(keyCode, modifiers)
  })
  // 快捷键桥：工作台 Web 端以 desktop 分支运行，通过 dshDesktop.shortcuts 读写真实偏好，
  // 通过 dshDesktop.keyboard.subscribe 收菜单命令。配置持久化到 userData/keybindings.json
  // （与原生 desktop 同路径、同协议），revision 随每次接受快照变化，菜单发命令时取当前 revision。
  const shortcutListeners = new Map()
  const publishShortcuts = snapshot => {
    if (win.isDestroyed()) return
    for (const listener of shortcutListeners.values()) {
      try { listener(snapshot) } catch (error) { log('快捷键订阅回调失败：' + error.message) }
    }
  }
  const shortcuts = require('./shortcuts-store.cjs').createShortcutStore(dataDir, process.platform, publishShortcuts)
  const shortcutsGet = (event, definitions) => {
    if (event.sender !== contents) return null
    // 原生协议在 get 时安装命令目录：edit 需要它做冲突校验，publish 需要它算菜单绑定。
    // 目录来自受信任的工作台页面，仍按原生规则校验（重复 ID、保留键、冲突默认）。
    shortcuts.setDefinitions(require('./shortcuts-protocol.cjs').parseShortcutDefinitions(definitions))
    return shortcuts.readCurrent()
  }
  const shortcutsEdit = (event, edit, expectedRevision) => {
    if (event.sender !== contents) return null
    return shortcuts.edit(edit, expectedRevision)
  }
  const shortcutsRecording = (event, active) => {
    if (event.sender !== contents || typeof active !== 'boolean') return
    contents.setIgnoreMenuShortcuts(active)
  }
  const shortcutsCloseWindow = (event, expected) => {
    if (event.sender !== contents || expected !== shortcuts.snapshot.revision) return
    if (shortcuts.snapshot.status !== 'ready' || win.isDestroyed()) return
    win.close()
  }
  // 每个渲染进程只需一个转发器：把发布快照推给页面。订阅/取消由 preload 侧本地维护监听器。
  const shortcutsSubscribe = event => {
    if (event.sender !== contents) return
    if (shortcutListeners.has(contents)) return
    const listener = snapshot => {
      if (!contents.isDestroyed() && contents.getURL().startsWith(webUrl)) {
        contents.send('dsh-desktop:shortcuts-changed', snapshot)
      }
    }
    shortcutListeners.set(contents, listener)
  }
  // 设置面板由工作台 Web 应用实现，以命令 settings.open 暴露。发命令级菜单输入而非按键，
  // 避免依赖 web:linux 默认绑定（该绑定在 DSH 里缺失，方德上按键方案会落空）。
  // revision 取当前快照，用户改过 settings.open 绑定也不影响菜单命令。
  const openSettings = () => {
    if (win.isDestroyed()) return
    const snapshot = shortcuts.snapshot
    if (snapshot.status !== 'ready' || typeof snapshot.revision !== 'string') return
    // 先把当前快照推给页面，确保它 configure 到本 revision，再发命令（同一 webContents 的 send 保序）。
    // 这样即使菜单点击紧跟在改键之后，页面也不会因为 revision 落后而丢弃命令。
    for (const listener of shortcutListeners.values()) {
      try { listener(snapshot) } catch (error) { log('快捷键订阅回调失败：' + error.message) }
    }
    contents.send('dsh-desktop:shortcuts-input', {
      kind: 'menu', commandId: 'settings.open', revision: snapshot.revision
    })
  }
  const popup = async (event, name, x, y) => {
    if (!trusted(event) || !['app', 'edit'].includes(name) || ![x, y].every(Number.isFinite)) return
    // 检查更新走内网 DSHHub 接口，目前仅支持 Windows。
    const items = name === 'app' ? [
      { label: '关于 DeepSeek Harness', click: () => showAboutDialog(win) },
      ...(supportsUpdates
        ? [{ label: '检查更新…', click: () => checkForUpdates().catch(error => log('检查更新异常：' + error.message)) }]
        : []),
      { type: 'separator' },
      { label: '设置…', click: openSettings },
      { label: '开发者工具', role: 'toggleDevTools' },
      { type: 'separator' },
      { label: '退出账号', click: () => { logout().catch(error => log('退出账号失败：' + error.message)) } },
      { label: '退出 DeepSeek Harness', click: () => app.quit() }
    ] : [
      editItem('撤销', 'Ctrl+Z', 'Z', ['control']),
      editItem('重做', 'Ctrl+Y', 'Y', ['control']),
      { type: 'separator' },
      editItem('剪切', 'Ctrl+X', 'X', ['control']),
      editItem('复制', 'Ctrl+C', 'C', ['control']),
      editItem('粘贴', 'Ctrl+V', 'V', ['control']),
      editItem('删除', 'Delete', 'Delete', []),
      { type: 'separator' },
      editItem('全选', 'Ctrl+A', 'A', ['control'])
    ]
    const menu = Menu.buildFromTemplate(items)
    const scale = contents.getZoomFactor()
    await new Promise(resolve => menu.popup({
      window: win, x: Math.round(x * scale), y: Math.round(y * scale), callback: resolve
    }))
  }
  ipcMain.on('caption:palette', palette)
  ipcMain.on('theme:sync', syncTheme)
  ipcMain.handle('caption:menu', popup)
  ipcMain.handle('dsh-desktop:shortcuts-get', shortcutsGet)
  ipcMain.handle('dsh-desktop:shortcuts-edit', shortcutsEdit)
  ipcMain.handle('dsh-desktop:shortcuts-recording', shortcutsRecording)
  ipcMain.handle('dsh-desktop:shortcuts-close-window', shortcutsCloseWindow)
  ipcMain.on('dsh-desktop:shortcuts-subscribe', shortcutsSubscribe)
  const sync = () => contents.send('caption:fullscreen', win.isFullScreen())
  win.on('enter-full-screen', sync)
  win.on('leave-full-screen', sync)
  contents.on('did-finish-load', sync)
  win.once('closed', () => {
    ipcMain.removeListener('caption:palette', palette)
    ipcMain.removeListener('theme:sync', syncTheme)
    ipcMain.removeHandler('caption:menu')
    ipcMain.removeHandler('dsh-desktop:shortcuts-get')
    ipcMain.removeHandler('dsh-desktop:shortcuts-edit')
    ipcMain.removeHandler('dsh-desktop:shortcuts-recording')
    ipcMain.removeHandler('dsh-desktop:shortcuts-close-window')
    ipcMain.removeListener('dsh-desktop:shortcuts-subscribe', shortcutsSubscribe)
    shortcuts.dispose?.()
    shortcutListeners.clear()
  })
}

function createWindows() {
  const options = {
    show: false,
    title: 'DeepSeek Harness',
    icon: path.join(packagedResources, process.platform === 'win32' ? 'icon.ico' : 'icon.png')
  }
  authSession = session.fromPartition('persist:enterprise')
  const customCaption = ['win32', 'linux'].includes(process.platform)
  const gatePalette = () => nativeTheme.shouldUseDarkColors
    ? { color: '#1b1b1c', symbolColor: '#f9fafb' }
    : { color: '#ffffff', symbolColor: '#0f1115' }
  const palette = gatePalette()
  gate = new BrowserWindow({
    ...options, width: 400, height: 508, resizable: false, maximizable: false, fullscreenable: false,
    ...(customCaption && {
      backgroundColor: palette.color,
      titleBarStyle: 'hidden',
      titleBarOverlay: { height: 40, ...palette }
    }),
    webPreferences: {
      session: authSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'login-preload.js')
    }
  })
  if (customCaption) {
    const syncGateTheme = () => {
      if (gate.isDestroyed()) return
      const next = gatePalette()
      gate.setBackgroundColor(next.color)
      gate.setTitleBarOverlay(next)
    }
    nativeTheme.on('updated', syncGateTheme)
    gate.once('closed', () => nativeTheme.off('updated', syncGateTheme))
  }
  const dark = nativeTheme.shouldUseDarkColors
  const color = dark ? '#1b1b1c' : '#f9fafb'
  workspace = new BrowserWindow({
    ...options, width: 1280, height: 820, minWidth: 520, minHeight: 600, skipTaskbar: true,
    ...(customCaption && {
      backgroundColor: color,
      titleBarStyle: 'hidden',
      titleBarOverlay: { height: 40, color, symbolColor: dark ? '#f9fafb' : '#0f1115' }
    }),
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      ...(customCaption && { preload: path.join(__dirname, 'workspace-preload.js') })
    }
  })
  if (customCaption) attachWorkspaceCaption(workspace)
  // 企业页面与本地工作台分开存储 Cookie，登录窗口不允许导航至工作台。
  const isLocalService = url => {
    const target = new URL(url)
    return target.port === String(port) && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  }
  authSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: isLocalService(details.url) })
  })
  gate.webContents.on('will-navigate', (event, url) => {
    // 本地登录页与状态页属于本应用自有页面，放行其 file:// 导航。
    const isOwnPage = url === loginUrl || url.startsWith(loginUrl + '?')
      || url === statusUrl || url.startsWith(statusUrl + '?')
    if (!isOwnPage) {
      // 登录门既不允许跳到本地工作台，也不允许在门里打开任意外链。
      event.preventDefault()
    }
  })
  workspace.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== webUrl) event.preventDefault()
  })
  workspace.on('show', () => {
    if (!allowed || background) workspace.hide()
    else {
      layoutNotice()
      autoUpdate?.onDisplayable()
    }
  })
  workspace.on('focus', () => autoUpdate?.onDisplayable())
  workspace.on('hide', closeUpdateNotice)
  workspace.on('resize', layoutNotice)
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
    { label: '退出 DeepSeek Harness', click: () => app.quit() }
  ]))
  tray.on('click', restore)
}

// 同一配置可能由多个安装目录共用，卸载请求仅交给本目录的实例。
const uninstallRequest = process.argv.includes('--quit-for-uninstall')
if (process.platform === 'win32' && process.argv.includes('--install-plugins')) {
  // 安装器同步等待退出码。此模式不创建窗口、托盘或 Web 服务。
  if (!app.requestSingleInstanceLock()) {
    app.exit(2)
  } else {
    app.whenReady()
      .then(installPlugins)
      .then(() => app.exit(0))
      .catch(error => {
        log('安装阶段插件安装失败：' + error.message)
        app.exit(1)
      })
  }
} else if (!app.requestSingleInstanceLock({ uninstallRequest, executable: process.execPath }) || uninstallRequest) {
  app.quit()
} else {
  app.on('second-instance', (_event, _argv, _cwd, data) => {
    if (!data?.uninstallRequest) return restore()
    if (data.executable?.toLowerCase() === process.execPath.toLowerCase()) app.quit()
  })
  app.on('activate', restore)
  app.on('before-quit', (event) => {
    autoUpdate?.stop()
    powerMonitor.off('resume', onPowerResume)
    if (reporterChild && !stopping) {
      // 给上报进程最多 2 秒收尾，再继续真正的退出流程。
      event.preventDefault()
      stopping = true
      stopSessionReporterOnQuit()
      return
    }
    stopping = true
    stopSessionReporterTimers()
    tray?.destroy()
    killWeb()
  })
  app.whenReady().then(() => {
    createWindows()
    setupTray()
    setupLoginIpc()
    setupAboutIpc()
    setupNoticeIpc()
    autoUpdate = createAutoUpdateScheduler({
      enabled: supportsUpdates && !!authConfig.baseUrl,
      check: options => queryUpdate(options).then(info => {
        discoveredUpdate = info || null
        return info
      }),
      stateFile: path.join(dataDir, 'auto-update-state.json'),
      scope: {
        baseUrl: authConfig.baseUrl, platform: process.platform,
        currentVersion: config.productVersion || app.getVersion()
      },
      isDisplayable: canShowNotice,
      showNotice: showUpdateNotice,
      hideNotice: closeUpdateNotice,
      log
    })
    powerMonitor.on('resume', onPowerResume)
    warmup = bootWeb().catch(error => fatal(error.message))
    authorize().catch(log)
  }).catch(error => {
    log(error.message)
    require('electron').dialog.showErrorBox('DeepSeek Harness 启动失败', error.message)
    app.quit()
  })
}
