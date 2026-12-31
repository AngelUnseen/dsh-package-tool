// 用轻量 Electron 桩加载真实 main.js，验证自动发现更新提示卡片、
// 静默复核与直接下载，以及点击「立即更新」前不请求安装包、点击后才下载。
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { pathToFileURL } = require('node:url')

const APP_DIR = path.join(__dirname, '../templates/app')
const mainSource = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8')
const autoSource = fs.readFileSync(path.join(APP_DIR, 'auto-update.cjs'), 'utf8')
  .replace('30 * 1000', '25')
  .replace('6 * 60 * 60 * 1000', '160')
  .replace('5 * 60 * 1000', '10')
  .replace('15 * 60 * 1000', '60')
  .replace('24 * 60 * 60 * 1000', '200')
  .replace('15 * 1000', '150')

class MockWebContents extends EventEmitter {
  constructor() {
    super()
    this.url = ''
    this.mainFrame = { url: '' }
    this.sent = []
    this.ipc = new EventEmitter()
    this.session = {
      cookies: { get: async () => [] },
      clearStorageData: async () => {},
      webRequest: { onBeforeRequest() {} }
    }
  }
  setWindowOpenHandler() {}
  getURL() { return this.url }
  loadFile(file, options) {
    const query = options?.query ? '?' + new URLSearchParams(options.query).toString() : ''
    this.url = pathToFileURL(file).href + query
    this.mainFrame.url = this.url
    this.emit('did-finish-load')
    return Promise.resolve()
  }
  loadURL(url) { this.url = url; this.mainFrame.url = url; return Promise.resolve() }
  send(channel, payload) { this.sent.push([channel, payload]) }
  focus() {}
  stop() {}
  close() { this.emit('destroyed') }
  isDestroyed() { return false }
  setIgnoreMenuShortcuts() {}
  sendInputEvent() {}
  getZoomFactor() { return 1 }
}

class MockView {
  constructor() {
    this.webContents = new MockWebContents()
    this.bounds = null
  }
  setBackgroundColor() {}
  setBounds(bounds) { this.bounds = bounds }
}

class MockWindow extends EventEmitter {
  constructor(options = {}) {
    super()
    this.options = options
    this.webContents = new MockWebContents()
    this.contentView = {
      views: [],
      addChildView: view => this.contentView.views.push(view),
      removeChildView: view => { this.contentView.views = this.contentView.views.filter(item => item !== view) }
    }
    this.bounds = { width: 1280, height: 820 }
    this.visible = false
    this.focused = false
    this.destroyed = false
  }
  show() { this.visible = true; this.emit('show') }
  hide() { this.visible = false; this.emit('hide') }
  focus() { this.focused = true; this.emit('focus') }
  isVisible() { return this.visible }
  isMinimized() { return false }
  isFocused() { return this.focused }
  isDestroyed() { return this.destroyed }
  getContentBounds() { return this.bounds }
  setBounds(bounds) { this.bounds = bounds }
  setSkipTaskbar() {}
  setTitleBarOverlay() {}
  setBackgroundColor() {}
  setMenu() {}
  loadFile(file, options) { return this.webContents.loadFile(file, options) }
  loadURL(url) { return this.webContents.loadURL(url) }
  destroy() { this.destroyed = true; this.emit('closed') }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const envelope = data => ({ code: 0, msg: 'success', data, timestamp: '2026-12-31T02:00:00Z', requestId: 'test' })

async function bootMain(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-auto-main-'))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  const payload = Buffer.from('installer-bytes-for-test')
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const downloadUrlPath = '/api/v1/client-downloads/12/file'
  const requests = []
  const state = { serverVersion: '1.2.4', hasUpdate: true, menuTarget: '检查更新…', quitCount: 0 }
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    if (req.url.startsWith(downloadUrlPath)) {
      res.end(payload)
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(envelope({
      hasUpdate: state.hasUpdate,
      version: state.serverVersion,
      downloadUrl: baseUrl + downloadUrlPath,
      sha256,
      fileName: `dsh-${state.serverVersion}-win-x64.exe`,
      sizeBytes: payload.length
    })))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(resolve)
  }))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const windows = []
  const views = []
  const downloads = []
  const realUpdater = require('../templates/app/updater.cjs')
  const updater = {
    ...realUpdater,
    downloadInstaller: async opts => {
      downloads.push(opts)
      return { path: opts.destPath, bytes: payload.length, sha256 }
    },
    writeUpdateLauncher: async () => path.join(dir, 'launcher.ps1'),
    launchUpdate: async () => 123
  }
  const autoModule = { exports: {} }
  vm.runInNewContext(autoSource, {
    module: autoModule, exports: autoModule.exports, require, process,
    Date, Math, JSON, AbortController, crypto, fs, setTimeout, clearTimeout
  })
  const autoUpdate = autoModule.exports

  const app = new EventEmitter()
  app.getPath = name => name === 'appData' ? path.join(dir, 'appData') : name === 'userData' ? dir : path.join(dir, name)
  app.setPath = () => {}
  app.setAppUserModelId = () => {}
  app.requestSingleInstanceLock = () => true
  app.getVersion = () => '1.2.3'
  app.whenReady = () => Promise.resolve()
  app.quit = () => { state.quitCount++ }
  const ipcMain = new EventEmitter()
  ipcMain.handle = (channel, listener) => ipcMain.on(channel, listener)
  ipcMain.removeHandler = channel => ipcMain.removeAllListeners(channel)
  const powerMonitor = new EventEmitter()
  const nativeTheme = { shouldUseDarkColors: false, themeSource: 'system', on() {}, off() {} }
  const electron = {
    app, ipcMain, powerMonitor, nativeTheme,
    safeStorage: {}, clipboard: { writeText() {} }, dialog: { showErrorBox() {} },
    session: {
      fromPartition: () => ({
        cookies: { get: async () => [] },
        clearStorageData: async () => {},
        webRequest: { onBeforeRequest() {} },
        fetch: async () => ({ status: 200, body: { cancel: async () => {} } })
      })
    },
    Menu: {
      buildFromTemplate: items => ({
        popup: options => {
          items.find(item => item.label === state.menuTarget)?.click?.()
          options.callback?.()
        }
      })
    },
    Tray: class extends EventEmitter {
      setToolTip() {} setContextMenu() {} destroy() {}
    },
    BrowserWindow: class extends MockWindow {
      constructor(opts) { super(opts); windows.push(this) }
    },
    WebContentsView: class extends MockView {
      constructor(opts) { super(opts); views.push(this) }
    }
  }
  const childProcess = {
    spawn: () => {
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 4242
      child.kill = () => {}
      setImmediate(() => child.stdout.write('dsh web: http://127.0.0.1:3080/?token=once\n'))
      return child
    }
  }
  const localModules = {
    './app-config.json': { productVersion: '1.2.3', authBaseUrl: baseUrl, authMethod: 'dshhub', profile: 'pmx' },
    './data-dir.cjs': { migrateDataDir: () => ({ dir, migrated: false }) },
    './web-supervisor.cjs': { choosePort: async () => 3080, MAX_WEB_RESTARTS: 3, WEB_RESTART_DELAYS: [5000], WEB_STABLE_MS: 300000 },
    './runtime.cjs': () => ({
      dshHome: dir, dshLauncher: path.join(dir, 'launcher.js'), childEnv: () => ({}),
      prepareProfile: async () => {}, installPlugins: async () => {}
    }),
    './password-store.cjs': () => ({ encrypt: () => '', decrypt: () => '' }),
    './updater.cjs': updater,
    './auto-update.cjs': autoUpdate,
    './workspace-picker.cjs': { serve() {} },
    './shortcuts-store.cjs': { createShortcutStore: () => ({ snapshot: { status: 'not-ready' }, dispose() {} }) },
    './shortcuts-protocol.cjs': { parseShortcutDefinitions: () => [] },
    './session-reporter.cjs': {}
  }
  const sandbox = {
    require: name => {
      if (name === 'electron') return electron
      if (name === 'node:child_process') return childProcess
      if (localModules[name]) return localModules[name]
      return require(name)
    },
    process: { ...process, platform: 'win32', arch: 'x64', argv: [], resourcesPath: dir, versions: { electron: '44.11.5' } },
    __dirname: APP_DIR, console, URL, URLSearchParams, AbortSignal, AbortController,
    setTimeout, clearTimeout, setInterval, clearInterval, Buffer, performance, Date, Promise,
    setImmediate, clearImmediate
  }
  vm.runInNewContext(mainSource, sandbox)
  let workspace
  for (let i = 0; i < 40; i++) {
    workspace = windows.find(win => win.options.width === 1280)
    if (workspace?.visible && workspace.focused) break
    await wait(25)
  }
  assert.ok(workspace, '工作台窗口应已创建')
  assert.equal(workspace.visible, true)
  assert.equal(workspace.focused, true)

  const activeNotice = () => workspace.contentView.views.find(view => view.webContents.url.includes('update-notice.html'))
  const waitFor = async (predicate, timeout = 900) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (predicate()) return true
      await wait(10)
    }
    return predicate()
  }
  const waitForNotice = version => waitFor(() => {
    const view = activeNotice()
    return !!view && (!version || view.webContents.url.includes('version=' + version))
  })
  const sendNoticeAction = action => {
    const view = activeNotice()
    assert.ok(view, '提示卡片应存在')
    ipcMain.emit('update-notice:action', {
      sender: view.webContents, senderFrame: view.webContents.mainFrame
    }, action)
  }
  const openMenu = () => ipcMain.emit('caption:menu', {
    sender: workspace.webContents, senderFrame: workspace.webContents.mainFrame
  }, 'app', 10, 40)
  return {
    dir, baseUrl, payload, sha256, downloadUrlPath, requests, views, windows,
    downloads, app, ipcMain, powerMonitor, workspace, state, activeNotice,
    waitFor, waitForNotice, sendNoticeAction, openMenu
  }
}

test('主进程提示卡片：位置尺寸、隐藏/恢复、关于窗口、更高版本刷新与手动检查流程', async t => {
  const h = await bootMain(t)

  // 25ms 后自动检查版本；此时只应有检查请求，不显示更新窗口，也不下载安装包。
  assert.equal(await h.waitForNotice('1.2.4'), true, '工作台右上角应出现紧凑提示卡片')
  assert.match(h.activeNotice().webContents.url, /update-notice\.html\?version=1\.2\.4/)
  assert.deepEqual({ ...h.activeNotice().bounds }, { x: 944, y: 56, width: 320, height: 132 })
  assert.equal(h.downloads.length, 0)
  assert.equal(h.requests.filter(url => url.startsWith(h.downloadUrlPath)).length, 0, '点击「立即更新」前不能请求安装包')
  assert.equal(h.windows.filter(win => win.options.title === '检查更新').length, 0)

  // 工作台隐藏、托盘恢复不应丢失已发现的新版本提示。
  h.workspace.hide()
  assert.equal(h.activeNotice(), undefined, '工作台隐藏时移除卡片覆盖层')
  h.workspace.show()
  h.workspace.focus()
  assert.equal(await h.waitForNotice('1.2.4'), true, '托盘恢复后应重新显示卡片')
  assert.deepEqual({ ...h.activeNotice().bounds }, { x: 944, y: 56, width: 320, height: 132 })

  // 打开并关闭关于窗口不应丢失提示。
  h.state.menuTarget = '关于 DeepSeek Harness'
  h.openMenu()
  assert.equal(h.views.at(-1).webContents.url.includes('about.html'), true)
  const aboutEvent = { sender: h.views.at(-1).webContents, senderFrame: h.views.at(-1).webContents.mainFrame }
  h.ipcMain.emit('about:close', aboutEvent)
  assert.equal(await h.waitForNotice('1.2.4'), true, '关于窗口关闭后应恢复卡片')

  // 提示展示期间服务端发布更高版本时，应刷新卡片中的版本号。
  h.state.serverVersion = '1.2.5'
  assert.equal(await h.waitForNotice('1.2.5'), true, '卡片版本号应刷新为 1.2.5')
  h.state.serverVersion = '1.2.4'
  assert.equal(await h.waitForNotice('1.2.4'), true)

  // 「稍后提醒」沿用 24 小时延后策略。
  h.sendNoticeAction('later')
  assert.equal(h.activeNotice(), undefined, '选择「稍后提醒」应关闭卡片')
  const state = JSON.parse(await fsp.readFile(path.join(h.dir, 'auto-update-state.json'), 'utf8'))
  assert.equal(state.version, '1.2.4')

  // 手动检查复用共享查询并打开已有更新窗口，展示版本、包大小与重启说明。
  h.state.menuTarget = '检查更新…'
  h.openMenu()
  let updateWindow
  for (let i = 0; i < 40; i++) {
    updateWindow = h.windows.find(win => win.options.title === '检查更新')
    const shown = updateWindow?.webContents.sent.some(([ch, payload]) =>
      ch === 'update:state' && payload.title === '发现新版本 1.2.4')
    if (shown) break
    await wait(10)
  }
  assert.ok(updateWindow, '「检查更新…」应打开已有更新窗口')
  const stateSent = () => updateWindow.webContents.sent.filter(([ch]) => ch === 'update:state').map(([, payload]) => payload)
  assert.ok(stateSent().some(item => item.title === '发现新版本 1.2.4' && item.action === '立即更新' &&
    item.detail.includes('更新包 0.0 MB') && item.detail.includes('请先保存工作')))
  assert.equal(h.downloads.length, 0)

  const updateEvent = { senderFrame: updateWindow.webContents.mainFrame }
  updateWindow.webContents.ipc.emit('update:action', updateEvent, 'install')
  for (let i = 0; i < 40 && h.downloads.length === 0; i++) await wait(10)
  assert.equal(h.downloads.length, 1, '点击「立即更新」后才下载安装包')
  assert.equal(h.downloads[0].sha256, h.sha256)
  assert.equal(h.downloads[0].sizeBytes, h.payload.length)
  for (let i = 0; i < 20 && h.state.quitCount === 0; i++) await wait(10)
  assert.equal(h.state.quitCount, 1, '校验通过后启动安装并退出应用')

  h.app.emit('before-quit', { preventDefault() {} })
  assert.equal(h.powerMonitor.listenerCount('resume'), 0)
})

test('卡片「立即更新」静默复核：同版本直接进入下载进度，无需二次确认', async t => {
  const h = await bootMain(t)
  assert.equal(await h.waitForNotice('1.2.4'), true)
  const checkCountBefore = h.requests.length

  h.sendNoticeAction('install')
  assert.equal(await h.waitFor(() => h.downloads.length === 1), true, '同版本应直接开始下载')
  const updateWindow = h.windows.find(win => win.options.title === '检查更新')
  assert.ok(updateWindow, '应打开已有更新窗口展示下载进度')
  const states = updateWindow.webContents.sent.filter(([ch]) => ch === 'update:state').map(([, payload]) => payload)
  assert.equal(states.some(item => item.title === '发现新版本 1.2.4'), false, '不需要用户再次确认版本')
  assert.equal(states[0]?.title, '正在下载更新  0%')
  assert.equal(h.requests.length, checkCountBefore + 1, '只静默复核一次版本，不重复查询')
  assert.equal(h.downloads[0].sha256, h.sha256)
  assert.equal(await h.waitFor(() => h.state.quitCount === 1), true)
  h.app.emit('before-quit', { preventDefault() {} })
})

test('卡片「立即更新」静默复核：版本变化刷新提示并等待重新确认', async t => {
  const h = await bootMain(t)
  assert.equal(await h.waitForNotice('1.2.4'), true)

  // 服务端在点击后发布更高版本：刷新卡片，不下载、不打开更新窗口。
  h.state.serverVersion = '1.2.5'
  h.sendNoticeAction('install')
  assert.equal(await h.waitForNotice('1.2.5'), true, '复核发现新版本后应刷新卡片')
  assert.equal(h.windows.filter(win => win.options.title === '检查更新').length, 0, '不应直接进入下载界面')
  assert.equal(h.downloads.length, 0, '版本变化时不能下载安装包')

  // 再次点击「立即更新」：同版本 1.2.5，直接进入下载。
  h.sendNoticeAction('install')
  assert.equal(await h.waitFor(() => h.downloads.length === 1), true)
  assert.match(h.downloads[0].destPath, /dsh-1\.2\.5-win-x64\.exe$/, '下载应使用复核后的新版本包')
  assert.equal(await h.waitFor(() => h.state.quitCount === 1), true)
  h.app.emit('before-quit', { preventDefault() {} })
})

test('卡片关闭按钮沿用 24 小时延后，复核时版本撤回清除提示', async t => {
  const h = await bootMain(t)
  assert.equal(await h.waitForNotice('1.2.4'), true)
  h.sendNoticeAction('close')
  assert.equal(h.activeNotice(), undefined)
  const snoozed = JSON.parse(await fsp.readFile(path.join(h.dir, 'auto-update-state.json'), 'utf8'))
  assert.equal(snoozed.version, '1.2.4')
  assert.ok(snoozed.remindAfter > Date.now(), '关闭按钮应写入延后到期时间（24 小时策略见单元测试）')

  // 换一个新版本触发提示，随后点击「立即更新」时服务端撤回该版本。
  h.state.serverVersion = '1.2.5'
  assert.equal(await h.waitForNotice('1.2.5'), true)
  await fsp.rm(path.join(h.dir, 'auto-update-state.json'), { force: true })
  h.state.hasUpdate = false
  h.sendNoticeAction('install')
  assert.equal(await h.waitFor(() => h.activeNotice() === undefined), true, '撤回版本应关闭卡片')
  assert.equal(h.downloads.length, 0)
  assert.equal(h.windows.filter(win => win.options.title === '检查更新').length, 0)
  await assert.rejects(fsp.access(path.join(h.dir, 'auto-update-state.json')))
  h.app.emit('before-quit', { preventDefault() {} })
})
