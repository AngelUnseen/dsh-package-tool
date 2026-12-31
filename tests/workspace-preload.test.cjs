const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const fs = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { adaptShortcuts } = require('../src/main/pack/shortcuts.ts')

const preload = readFileSync(require.resolve('../templates/app/workspace-preload.js'), 'utf8')

for (const platform of ['win32', 'linux']) test(platform + ' 保留桌面布局和标题栏', () => {
  const styles = new Map()
  const root = { dataset: {}, style: { setProperty: styles.set.bind(styles) } }
  vm.runInNewContext(preload, {
    require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { on() {} } }),
    process: { platform },
    document: { documentElement: root },
    window: { addEventListener() {} }
  })

  assert.equal(root.dataset.platform, platform)
  assert.equal(root.dataset.windowsTitlebar, '')
  assert.equal(styles.get('--dsh-windows-titlebar-height'), '40px')
})

test('登录和状态页共享标题栏，拖拽区域只在 Windows 和 Linux 启用', () => {
  const script = readFileSync(require.resolve('../templates/app/login-preload.js'), 'utf8')
  for (const platform of ['win32', 'linux', 'darwin']) {
    const root = { dataset: {} }
    vm.runInNewContext(script, {
      require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: {} }),
      process: { platform },
      document: { documentElement: root },
      window: { addEventListener(name, callback) { if (name === 'DOMContentLoaded') callback() } }
    })
    assert.equal('windowsTitlebar' in root.dataset, platform !== 'darwin')
  }
  for (const page of ['login.html', 'index.html']) {
    const html = readFileSync(join(__dirname, '../templates/app', page), 'utf8')
    assert.match(html, /href="gate\.css"/)
    assert.match(html, /<div class="gate-caption" aria-hidden="true"><\/div>/)
  }
})

// 构造能跑完 DOMContentLoaded 回调的最小 DOM，验证窗口栏菜单结构与焦点/选区恢复。
function captionEnv(platform) {
  const invocations = []
  const listeners = { document: {}, window: {} }
  const styles = new Map()
  const root = {
    dataset: {}, style: { setProperty: styles.set.bind(styles) },
    toggleAttribute(name, force) { if (force) this.dataset[name] = ''; else delete this.dataset[name] }
  }
  const makeButton = () => ({
    attrs: {}, tabIndex: undefined,
    setAttribute(k, v) { this.attrs[k] = v },
    getAttribute(k) { return this.attrs[k] },
    addEventListener() {}, focus() { env.document.activeElement = this },
    getBoundingClientRect() { return { left: 10, bottom: 40 } },
    click() { return this.onclick?.() }
  })
  const button1 = makeButton()
  const button2 = makeButton()
  const nav = { children: [button1, button2] }
  const shadow = {
    contains() { return false },
    querySelector(sel) { return sel.includes('menubar') ? nav : null },
    set innerHTML(html) { this.html = html }
  }
  class HTMLElement {}
  let host
  const env = {
    HTMLElement,
    document: {
      documentElement: root, head: {}, body: { append() {} }, activeElement: null,
      createElement(tag) {
        const el = {
          tag, style: { cssText: '' }, attachShadow() { return shadow },
          getBoundingClientRect() { return { left: 10, bottom: 40 } },
          getContext() {
            return { clearRect() {}, fillRect() {}, set fillStyle(v) {}, getImageData() { return { data: [0, 0, 0, 0] } } }
          }
        }
        if (tag === 'div' && !host) host = el
        return el
      },
      addEventListener(type, fn) { listeners.document[type] = fn },
      removeEventListener() {}, getSelection() { return null }
    },
    window: { addEventListener(type, fn) { listeners.window[type] = fn } },
    require: () => ({
      contextBridge: { exposeInMainWorld() {} },
      ipcRenderer: {
        on() {}, off() {}, invoke(...args) { invocations.push(args); return Promise.resolve() }, send() {}
      }
    }),
    process: { platform },
    HTMLInputElement: class HTMLInputElement extends HTMLElement {
      constructor() { super(); this.selectionStart = 2; this.selectionEnd = 5; this.selectionDirection = 'forward'; this.isConnected = true }
      focus() { env.document.activeElement = this }
      setSelectionRange(start, end, direction) { this.restored = [start, end, direction] }
      matches() { return false }
    },
    HTMLTextAreaElement: class HTMLTextAreaElement {},
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: fn => { fn(); return 1 }, cancelAnimationFrame() {},
    getComputedStyle: () => ({ backgroundColor: '', color: '' })
  }
  vm.runInNewContext(preload, env)
  listeners.window.DOMContentLoaded()
  return { env, invocations, listeners, button1, button2, shadow, getHost: () => host }
}

test('窗口栏菜单对齐原生：两个 menuitem 与 menubar 语义', () => {
  const { shadow, button1, button2 } = captionEnv('win32')
  assert.match(shadow.html, /role="menubar" aria-label="应用菜单"/)
  assert.equal((shadow.html.match(/role="menuitem"/g) || []).length, 2)
  for (const button of [button1, button2]) {
    assert.equal(button.attrs['aria-haspopup'], 'menu')
    assert.equal(button.attrs['aria-expanded'], 'false')
  }
  assert.equal(button1.tabIndex, 0)
  assert.equal(button2.tabIndex, -1)
})

test('两个按钮分别请求 app / edit 菜单并把位置交给主进程', async () => {
  const { invocations, button1, button2 } = captionEnv('win32')
  await button1.onclick()
  await button2.onclick()
  assert.deepEqual(invocations, [
    ['caption:menu', 'app', 10, 40],
    ['caption:menu', 'edit', 10, 40]
  ])
  assert.equal(button1.getAttribute('aria-expanded'), 'false')
  assert.equal(button2.getAttribute('aria-expanded'), 'false')
})

test('弹菜单后恢复编辑器的焦点与选区，让真实按键落在原处', () => {
  const { env, listeners, button1, getHost } = captionEnv('win32')
  const input = new env.HTMLInputElement()
  listeners.document.focusout({ composedPath: () => [input] })
  // 弹原生菜单后焦点落在宿主容器上，此时点击按钮应先恢复编辑器。
  env.document.activeElement = getHost()
  button1.onclick()
  assert.equal(env.document.activeElement, input)
  assert.deepEqual(input.restored, [2, 5, 'forward'])
})

test('主进程菜单模板：应用含设置项，编辑发真实按键，设置走命令级桥', () => {
  const main = readFileSync(require.resolve('../templates/app/main.js'), 'utf8')
  assert.match(main, /关于 DeepSeek Harness/)
  assert.match(main, /\{ label: '设置…', click: openSettings \}/, '设置项应走 Web 端 settings.open 命令')
  assert.match(main, /开发者工具/, 'toggleDevTools 应保留')
  const template = main.split("const items = name === 'app' ? ")[1].split('] : [')[0] + ']'
  const flags = main.slice(main.indexOf('const debUpdate ='), main.indexOf('const host ='))
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
    const items = vm.runInNewContext(flags + ';' + template, { process: { platform, arch }, openSettings() {} })
    assert.deepEqual(Array.from(items, item => item.label || item.type), [
      '关于 DeepSeek Harness', ...(arch === 'x64' ? ['检查更新…'] : []),
      'separator', '设置…', '开发者工具',
      'separator', '退出账号', '退出 DeepSeek Harness'
    ])
  }
  assert.equal((main.match(/\{ label: '退出 DeepSeek Harness', click: \(\) => app\.quit\(\) \}/g) || []).length, 2, '应用菜单与托盘菜单退出项应同名')
  assert.doesNotMatch(main, /label: '切换全屏'/)
  assert.doesNotMatch(main, /label: '最小化'/)
  // 设置项发命令级 menu input，不再依赖 web:linux 默认绑定（DSH 里缺失，方德会落空）。
  assert.match(main, /kind: 'menu', commandId: 'settings\.open', revision/)
  assert.match(main, /contents\.send\('dsh-desktop:shortcuts-input'/)
  assert.match(main, /ipcMain\.handle\('dsh-desktop:shortcuts-get', shortcutsGet\)/)
  // 真实偏好存储：revision 随快照变化，配置落 userData/keybindings.json。
  assert.match(main, /createShortcutStore\(dataDir, process\.platform, publishShortcuts\)/)
  assert.match(main, /shortcuts\.snapshot\.revision/)
  // get 必须安装命令目录，否则 edit 永远 not-ready（原生协议的硬约束）。
  assert.match(main, /shortcuts\.setDefinitions\(require\('\.\/shortcuts-protocol\.cjs'\)\.parseShortcutDefinitions\(definitions\)\)/)
  // 菜单发命令前先把当前快照推给页面，避免 revision 落后导致命令被丢弃。
  assert.match(main, /for \(const listener of shortcutListeners\.values\(\)\)[\s\S]*listener\(snapshot\)/)
  for (const channel of ['shortcuts-edit', 'shortcuts-recording', 'shortcuts-close-window', 'shortcuts-subscribe']) {
    assert.match(main, new RegExp("'dsh-desktop:" + channel + "'"))
  }
  for (const label of ['撤销', '重做', '剪切', '复制', '粘贴', '删除', '全选']) {
    assert.match(main, new RegExp("editItem\\('" + label + "'"))
  }
  assert.match(main, /sendInputEvent\(\{ type: 'keyDown', keyCode, modifiers \}\)/)
  assert.match(main, /sendInputEvent\(\{ type: 'keyUp', keyCode, modifiers \}\)/)
  assert.doesNotMatch(main, /\{ label: '撤销', role: 'undo' \}/)
})

test('关于弹窗展示版本和平台，复制信息不包含鉴权配置，Windows 和方德都能检查更新', () => {
  const main = readFileSync(require.resolve('../templates/app/main.js'), 'utf8')
  const about = readFileSync(require.resolve('../templates/app/about.html'), 'utf8')
  assert.match(main, /new WebContentsView\(/)
  assert.match(about, /<title>关于 DeepSeek Harness<\/title>/)
  assert.match(about, /<img id="logo" src="icon.png"/)
  assert.match(about, /复制版本信息/)
  assert.match(about, /ok.hidden = params.get\('updates'\) !== '1'/)
  const source = main.slice(main.indexOf('const debUpdate ='), main.indexOf('const host =')) +
    main.slice(main.indexOf('function aboutDetails()'), main.indexOf('const noticeFile ='))
  for (const platform of ['win32', 'linux']) {
    const handlers = {}
    const register = (name, callback) => { handlers[name] = callback }
    const contents = { isDestroyed: () => false, mainFrame: { url: 'file:///about.html?version=1' } }
    const event = { sender: contents, senderFrame: contents.mainFrame }
    const calls = []
    let copied
    const details = vm.runInNewContext(source + '\nsetupAboutIpc(); aboutDetails()', {
      config: { productVersion: '1.2.3', dshVersion: '0.2.2', profile: 'pmx',
        nodeVersion: '24', pythonVersion: '3.12', authBaseUrl: 'private', password: 'secret' },
      process: { platform, arch: 'x64', versions: { electron: '44' } },
      ipcMain: { on: register, handle: register }, aboutUrl: 'file:///about.html',
      aboutView: { webContents: contents },
      require: () => ({ clipboard: { writeText: text => { copied = text } } }),
      closeAbout: () => calls.push('close'),
      checkForUpdates: async () => calls.push('update')
    })
    assert.equal(details.updates, '1')
    assert.doesNotMatch(JSON.stringify(details), /private|secret/)
    assert.equal(handlers['about:copy']({ ...event, sender: {} }), false)
    assert.equal(copied, undefined)
    assert.equal(handlers['about:copy'](event), true)
    assert.equal(copied, ['DeepSeek Harness 1.2.3', '内核版本: 0.2.2', 'Node.js: 24', 'Python: 3.12',
      'Electron: 44', 'Platform: ' + (platform === 'win32' ? 'Windows' : 'Linux') + ' x64', 'Profile: pmx'].join('\n'))
    handlers['about:update'](event)
    assert.deepEqual(calls, ['close', 'update'])
  }
})

test('退出账号保留账号、清除密码与企业登录态，重新登录后重载工作台', () => {
  const main = readFileSync(require.resolve('../templates/app/main.js'), 'utf8')
  const logout = main.slice(main.indexOf('async function logout()'), main.indexOf('// 渲染层登录页通过 IPC 提交'))
  assert.ok(logout.length > 0, '应定义退出账号流程')
  assert.match(logout, /clearSavedPassword\(\)/)
  // 退出账号只清密码与自动登录偏好，不得删除保存的账号。
  assert.doesNotMatch(logout, /clearCredentials\(\)/)
  const clearSaved = main.slice(main.indexOf('function clearSavedPassword()'), main.indexOf('async function tryAutoLogin()'))
  assert.ok(clearSaved.length > 0, '应定义仅清密码、保留账号的逻辑')
  assert.match(clearSaved, /saveCredentials\(\{ username: saved\.username \}\)/)
  assert.match(logout, /authSession\.clearStorageData\(\)/)
  assert.match(logout, /workspaceStale = true/)
  assert.match(logout, /workspace\.loadURL\('about:blank'\)/)
  assert.match(logout, /allowed = false/)
  assert.match(logout, /await gate\.loadFile\(loginFile\)/)
  // 重登后按去掉一次性 token 的本机地址重载工作台。
  assert.match(main, /url\.searchParams\.delete\('token'\)/)
  assert.match(main, /if \(workspaceStale\) \{\s*await navigate\(workspace, workspaceHomeUrl\(\), '本地工作台'\)/)
})

test('preload 暴露原生形状的 dshDesktop 快捷键桥', () => {
  const exposed = []
  const on = []
  const invoked = []
  const sent = []
  const env = {
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, api) => exposed.push([name, api]) },
      ipcRenderer: {
        on: ch => on.push(ch), off() {}, removeListener() {},
        send: ch => sent.push(ch),
        invoke: (ch, ...args) => { invoked.push([ch, ...args]); return Promise.resolve() }
      }
    }),
    process: { platform: 'linux' },
    document: { documentElement: null },
    window: { addEventListener() {} },
    MutationObserver: class { observe() {} disconnect() {} }
  }
  vm.runInNewContext(preload, env)
  const [name, api] = exposed[0]
  assert.equal(name, 'dshDesktop')
  assert.equal(api.protocolVersion, 1)
  for (const method of ['get', 'edit', 'recording', 'subscribe']) {
    assert.equal(typeof api.shortcuts[method], 'function', 'shortcuts.' + method + ' 应为函数')
  }
  for (const method of ['subscribe', 'closeWindow']) {
    assert.equal(typeof api.keyboard[method], 'function', 'keyboard.' + method + ' 应为函数')
  }
  api.keyboard.subscribe(() => {})
  assert.ok(on.includes('dsh-desktop:shortcuts-input'))
  api.shortcuts.get([])
  assert.ok(invoked.some(([ch]) => ch === 'dsh-desktop:shortcuts-get'))
  api.shortcuts.edit({ type: 'reset-all' }, 'rev-1')
  assert.ok(invoked.some(([ch, edit, rev]) => ch === 'dsh-desktop:shortcuts-edit' && edit.type === 'reset-all' && rev === 'rev-1'))
  api.shortcuts.recording(true)
  assert.ok(invoked.some(([ch, active]) => ch === 'dsh-desktop:shortcuts-recording' && active === true))
  api.keyboard.closeWindow('rev-2')
  assert.ok(invoked.some(([ch, rev]) => ch === 'dsh-desktop:shortcuts-close-window' && rev === 'rev-2'))
  const off = api.shortcuts.subscribe(() => {})
  assert.ok(sent.includes('dsh-desktop:shortcuts-subscribe'))
  assert.ok(on.includes('dsh-desktop:shortcuts-changed'))
  assert.equal(typeof off, 'function')
  off()
})

test('快捷键偏好存储：读默认、编辑落盘、revision 变化、stale 拒绝、冲突校验', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-shortcut-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const { createShortcutStore } = require('../templates/app/shortcuts-store.cjs')
  let published = 0
  const store = createShortcutStore(dir, 'win32', () => published++)
  const defs = [
    { id: 'settings.open', defaults: { 'desktop:windows': { code: 'Comma', modifiers: ['control'] } } },
    { id: 'page.close', defaults: { 'desktop:windows': { code: 'KeyW', modifiers: ['control'] } } }
  ]
  store.setDefinitions(defs)
  const initial = await store.readCurrent()
  assert.equal(initial.status, 'ready')
  assert.equal(initial.usingDefaults, true)
  assert.equal(typeof initial.revision, 'string')

  const saved = await store.edit({ type: 'set', id: 'settings.open', binding: { code: 'KeyP', modifiers: ['control', 'shift'] } }, initial.revision)
  assert.equal(saved.status, 'saved')
  assert.notEqual(saved.snapshot.revision, initial.revision, 'revision 应随编辑变化')
  assert.ok(saved.snapshot.sequence > initial.sequence)
  assert.ok(published > 0, '接受快照后应发布给订阅者')
  const file = join(dir, 'keybindings.json')
  const raw = await fs.readFile(file, 'utf8')
  assert.equal(JSON.parse(raw).profiles['desktop:windows']['settings.open'].code, 'KeyP')

  const stale = await store.edit({ type: 'set', id: 'settings.open', binding: { code: 'KeyQ', modifiers: ['control'] } }, initial.revision)
  assert.equal(stale.status, 'stale', '旧 revision 应被拒绝')

  const current = await store.readCurrent()
  const conflict = await store.edit({ type: 'set', id: 'page.close', binding: { code: 'KeyP', modifiers: ['control', 'shift'] } }, current.revision)
  assert.equal(conflict.status, 'conflict')
  assert.ok(conflict.conflicts.includes('settings.open'))

  const reset = await store.edit({ type: 'reset-all' }, current.revision)
  assert.equal(reset.status, 'saved')
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).profiles['desktop:windows'], {})
  store.dispose()
})

test('快捷键桥适配：平台检测保留、native 判断改 false，重复适配幂等', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-shortcuts-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const lib = join(dir, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'lib')
  await fs.mkdir(lib, { recursive: true })
  const file = join(lib, 'client.js')
  await fs.writeFile(file, `
    const desktop = (window.dshDesktop?.keyboard === undefined ? undefined : document.documentElement.dataset.platform)
    if (desktop !== undefined && !window.dshDesktop?.keyboard)
      throw new Error('Desktop keyboard bridge unavailable')
    if (false) installKeyboard(window, registry, fixed, keyboard!==void 0&&(this.platform===\`macos\`||this.platform===\`windows\`))
    desktop === undefined ? 'web' : 'desktop'
  `)
  await adaptShortcuts(dir, () => {})
  const code = await fs.readFile(file, 'utf8')
  assert.match(code, /installKeyboard\(window, registry, fixed, false\)/, 'native 判断应改为 false')
  await adaptShortcuts(dir, () => {})
  assert.equal(await fs.readFile(file, 'utf8'), code, '重复适配应幂等')
  // 有桥走 desktop 分支，物理键 native 恒 false。
  for (const platform of ['linux', 'win32']) {
    const document = { documentElement: { dataset: { platform } } }
    const window = { dshDesktop: { keyboard: {} } }
    assert.equal(vm.runInNewContext(code, { document, window }), 'desktop')
  }
})

test('工作台换肤同步原生主题，关于与检查更新弹窗随之深浅色切换', () => {
  const main = readFileSync(require.resolve('../templates/app/main.js'), 'utf8')
  const about = readFileSync(require.resolve('../templates/app/about.html'), 'utf8')
  assert.match(about, /@media \(prefers-color-scheme: dark\)/)
  assert.match(preload, /ipcRenderer\.send\('theme:sync', dark\)/)
  assert.match(main, /ipcMain\.on\('theme:sync', syncTheme\)/)
  assert.match(main, /ipcMain\.removeListener\('theme:sync', syncTheme\)/)

  const isDark = vm.runInNewContext(
    preload.slice(preload.indexOf('  function isDark('), preload.indexOf('  const system = matchMedia(')) + '\nisDark',
    {}
  )
  assert.equal(isDark('#f9fafb'), false)
  assert.equal(isDark('#1b1b1c'), true)
  assert.equal(isDark('#232324'), true)
  assert.equal(isDark(null), null)

  const themeSource = main.slice(main.indexOf('let systemDark = '), main.indexOf('// 会话归档上报总开关'))
  const lightSystem = vm.runInNewContext(themeSource + '\nthemeSourceFor', {
    nativeTheme: { shouldUseDarkColors: false, on: () => {} }
  })
  assert.equal(lightSystem(false), 'system')
  assert.equal(lightSystem(true), 'dark')
  const darkSystem = vm.runInNewContext(themeSource + '\nthemeSourceFor', {
    nativeTheme: { shouldUseDarkColors: true, on: () => {} }
  })
  assert.equal(darkSystem(true), 'system')
  assert.equal(darkSystem(false), 'light')

  const syncSource = main.slice(main.indexOf('  const syncTheme = '), main.indexOf('  // 编辑菜单按原生 desktop 机制'))
  const calls = []
  const native = { source: 'system' }
  const syncTheme = vm.runInNewContext(syncSource + '\nsyncTheme', {
    trusted: event => event.ok,
    nativeTheme: {
      get themeSource() { return native.source },
      set themeSource(value) { native.source = value; calls.push(value) }
    },
    themeSourceFor: dark => dark ? 'dark' : 'light'
  })
  syncTheme({ ok: false }, true)
  syncTheme({ ok: true }, 'dark')
  assert.deepEqual(calls, [])
  syncTheme({ ok: true }, true)
  syncTheme({ ok: true }, true)
  assert.deepEqual(calls, ['dark'])
})

test('自动发现更新提示由主进程覆盖层管理，仅传版本文本并校验来源与动作', () => {
  const main = readFileSync(require.resolve('../templates/app/main.js'), 'utf8')
  const html = readFileSync(require.resolve('../templates/app/update-notice.html'), 'utf8')
  const preload = readFileSync(require.resolve('../templates/app/update-notice-preload.js'), 'utf8')

  // workspace-preload.js 仅在 customCaption 启用时加载；提示覆盖层不依赖渲染层桥。
  assert.match(main, /\.\.\.\(customCaption && \{ preload: path\.join\(__dirname, 'workspace-preload\.js'\) \}\)/)
  assert.match(html, /default-src 'none'/)
  assert.match(html, /getElementById\('version'\)\.textContent/)
  assert.match(html, /发现新版本 v<span id="version"><\/span>/)
  assert.match(html, /更新完成后将自动重启应用，请先保存工作/)
  assert.match(html, /id="install"[^>]*>立即更新</)
  assert.match(html, /id="later"[^>]*>稍后提醒</)
  assert.match(html, /id="close"[^>]*aria-label="关闭"/)
  assert.match(html, /prefers-color-scheme: dark/)
  assert.match(html, /width: 100%; height: 100%/)
  assert.doesNotMatch(html, /downloadUrl|sha256|innerHTML/)
  assert.match(preload, /noticeApi/)
  assert.match(preload, /'update-notice:action'/)
  assert.doesNotMatch(preload, /downloadUrl|sha256|downloadInstaller/)

  assert.match(main, /createAutoUpdateScheduler\(\{/)
  assert.match(main, /stateFile: path\.join\(dataDir, 'auto-update-state\.json'\)/)
  assert.match(main, /queryUpdate\(\)/)
  assert.match(main, /autoUpdate\?\.refresh\(info\)/)
  assert.match(main, /autoUpdate\?\.snooze\(shownVersion\)/)
  assert.match(main, /autoUpdate\?\.setPaused\(true\)/)
  assert.match(main, /finally \{\s*autoUpdate\?\.setPaused\(false\)/)
  assert.match(main, /powerMonitor\.on\('resume', onPowerResume\)/)
  assert.match(main, /powerMonitor\.off\('resume', onPowerResume\)/)
  assert.match(main, /win\.on\('resize', layoutNotice\)/)
  assert.match(main, /win\.once\('hide', closeUpdateNotice\)/)
  assert.match(main, /win\.once\('closed', closeUpdateNotice\)/)
  assert.match(main, /const NOTICE_WIDTH = 320/)
  assert.match(main, /const NOTICE_HEIGHT = 132/)
  assert.match(main, /const NOTICE_MARGIN = 16/)
  assert.match(main, /const NOTICE_TOP = 40 \+ NOTICE_MARGIN/)
  assert.match(main, /width: cardWidth,\s*height: NOTICE_HEIGHT/)
  assert.match(main, /event\.senderFrame\.url\.startsWith\(noticeUrl \+ '\?'\)/)
  // 提示隐藏/恢复与更高版本刷新：展示层不丢失已发现状态，同版本不重复重建。
  assert.match(main, /if \(noticeVersion === normalized\) return/)
  assert.match(main, /noticeVersion = normalized/)
  assert.match(main, /function closeAbout\(\) \{[\s\S]*?autoUpdate\?\.onDisplayable\(\)/)
  assert.match(main, /autoUpdate\?\.clear\(\)/)
  assert.match(main, /async function confirmAndInstallNotice\(version\)/)
  assert.match(main, /if \(initialInfo\) await install\(\)/)

  const source = main.slice(main.indexOf('function setupNoticeIpc()'), main.indexOf('let updateWindow'))
  const handlers = {}
  const calls = []
  const mainFrame = { url: 'file:///update-notice.html?version=1.2.4' }
  const contents = { isDestroyed: () => false, mainFrame }
  vm.runInNewContext(source + '\nsetupNoticeIpc()', {
    ipcMain: { on: (channel, callback) => { handlers[channel] = callback } },
    noticeView: { webContents: contents },
    noticeUrl: 'file:///update-notice.html',
    noticeVersion: '1.2.4',
    autoUpdate: { snooze: version => calls.push(['snooze', version]) },
    confirmAndInstallNotice: version => { calls.push(['install', version]); return Promise.resolve() },
    log: () => {}
  })
  const event = { sender: contents, senderFrame: mainFrame }
  handlers['update-notice:action']({ ...event, sender: {} }, 'later')
  handlers['update-notice:action']({ ...event, senderFrame: { url: 'https://evil.example' } }, 'later')
  handlers['update-notice:action'](event, 'view')
  assert.deepEqual(calls, [])
  handlers['update-notice:action'](event, 'later')
  handlers['update-notice:action'](event, 'close')
  assert.deepEqual(calls, [['snooze', '1.2.4'], ['snooze', '1.2.4']])
  handlers['update-notice:action'](event, 'install')
  assert.deepEqual(calls.at(-1), ['install', '1.2.4'])
})
