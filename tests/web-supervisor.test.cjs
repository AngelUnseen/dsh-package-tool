const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  MAX_PORT_TRIES,
  MAX_WEB_RESTARTS,
  WEB_RESTART_DELAYS,
  choosePort,
  probePort
} = require('../templates/app/web-supervisor.cjs')

function fakeCreateServer(busyPorts) {
  return () => ({
    once(event, cb) {
      if (event === 'error') this.onError = cb
      return this
    },
    listen(port, _host, cb) {
      if (busyPorts.has(port)) {
        this.onError(Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }))
      } else {
        queueMicrotask(() => cb())
      }
      return this
    },
    close(cb) {
      if (cb) queueMicrotask(() => cb())
    }
  })
}

test('默认端口空闲时直接使用默认端口', async () => {
  const logs = []
  const port = await choosePort({
    basePort: 3080,
    host: '127.0.0.1',
    createServer: fakeCreateServer(new Set()),
    log: message => logs.push(message)
  })
  assert.equal(port, 3080)
  assert.equal(logs.length, 0)
})

test('默认端口被占用时顺延并写入日志', async () => {
  const logs = []
  const port = await choosePort({
    basePort: 3080,
    host: '127.0.0.1',
    createServer: fakeCreateServer(new Set([3080, 3081])),
    log: message => logs.push(message)
  })
  assert.equal(port, 3082)
  assert.deepEqual(logs, ['本机端口 3080 已占用，改用端口 3082'])
})

test('连续端口都被占用时抛出明确错误', async () => {
  const busy = new Set(Array.from({ length: MAX_PORT_TRIES }, (_, i) => 3080 + i))
  await assert.rejects(
    () => choosePort({ basePort: 3080, host: '127.0.0.1', maxTries: 4, createServer: fakeCreateServer(busy) }),
    /本机端口 3080 至 3083 均被占用.*EADDRINUSE/
  )
})

test('非法端口配置直接拒绝', async () => {
  await assert.rejects(
    () => choosePort({ basePort: 0, host: '127.0.0.1', createServer: fakeCreateServer(new Set()) }),
    /本机端口配置无效/
  )
})

test('真实探针能识别占用并在释放后复用端口', async () => {
  const net = require('node:net')
  const blocker = net.createServer()
  const port = await new Promise(resolve => blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port)))
  try {
    await assert.rejects(() => probePort(port, '127.0.0.1'), /EADDRINUSE/)
  } finally {
    await new Promise(resolve => blocker.close(resolve))
  }
  assert.equal(await probePort(port, '127.0.0.1'), port)
})

test('恢复策略为有限次退避重启', () => {
  assert.equal(MAX_WEB_RESTARTS, 3)
  assert.deepEqual(WEB_RESTART_DELAYS, [5000, 15000, 30000])
})

// 在隔离环境中运行壳层实际恢复流程，用假时钟和子进程代替 Electron。
function mockWeb() {
  const source = fs.readFileSync(path.join(__dirname, '../templates/app/main.js'), 'utf8')
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end))
  const state = {
    ...require('../templates/app/web-supervisor.cjs'),
    webReady: false, webReadySince: 0, webRestarts: 0, webError: '', webChild: null,
    recoveringWeb: false, stopping: false, allowed: true, background: true,
    gate: {}, workspace: null, basePort: 8000, host: 'localhost',
    log() {}, prepareProfile() {}, choosePort: () => 8000,
    clock: 0, waits: [], failures: [], starts: 0, auth: 0,
    performance: { now: () => state.clock },
    delay(ms) { state.waits.push(ms); state.clock += ms },
    fatal(message) { state.failures.push(message) },
    async authorize() { state.auth++ },
    startWeb() {
      state.starts++
      state.webChild = new (require('node:events').EventEmitter)()
      state.webChild.once('close', () => {
        state.webChild = null
        state.handleWebExit(1)
      })
    },
    waitForWeb() {}, setTimeout, clearTimeout
  }
  require('node:vm').runInNewContext([
    section('async function bootWeb()', 'function fatal('),
    section('function handleWebExit(', 'function workspaceHomeUrl('),
    section('function stopFailedWeb(', 'function killWeb(')
  ].join('\n'), state)
  state.crash = async () => {
    state.webChild.emit('close')
    await new Promise(resolve => setImmediate(resolve))
  }
  return state
}

test('服务每次都能启动但随即崩溃，累计三次后停止自动恢复', async () => {
  const web = mockWeb()
  await web.bootWeb()
  for (let i = 0; i < 4; i++) await web.crash()
  assert.deepEqual(web.waits, [5000, 15000, 30000])
  assert.equal(web.failures.length, 1)
  assert.equal(web.webChild, null)
  web.allowed = false
  await web.recoverWeb('手动重试', true)
  assert.equal(web.auth, 1)
  assert.equal(web.webRestarts, 1)
  assert.equal(web.waits.length, 3)
})

test('只有连续稳定运行满五分钟才重新从 5 秒开始', async () => {
  const web = mockWeb()
  await web.bootWeb()
  await web.crash()
  web.clock += 299999
  await web.crash()
  web.clock += 300000
  await web.crash()
  assert.deepEqual(web.waits, [5000, 15000, 5000])
})

test('手动恢复启动超时后等待旧进程关闭，后续分别等待 15 和 30 秒', async () => {
  const web = mockWeb()
  web.waitForWeb = () => { throw new Error('启动超时') }
  const closed = []
  web.killWeb = () => {
    const old = web.webChild
    setImmediate(() => {
      closed.push(web.starts)
      old.emit('close')
    })
  }
  await web.recoverWeb('手动重试', true)
  assert.deepEqual(closed, [1, 2, 3])
  assert.deepEqual(web.waits, [15000, 30000])
  assert.deepEqual(web.failures, ['启动超时'])
})

test('旧进程未确认关闭时停止拉起新进程', async () => {
  const web = mockWeb()
  web.waitForWeb = () => { throw new Error('启动超时') }
  web.killWeb = () => {}
  web.setTimeout = (callback, ms) => {
    assert.equal(ms, 10000)
    queueMicrotask(callback)
  }
  await web.recoverWeb('手动重试', true)
  assert.equal(web.starts, 1)
  assert.match(web.failures[0], /未能退出/)
})

test('壳层接入动态端口、异常自愈和状态页手动重试', () => {
  const appDir = path.join(__dirname, '../templates/app')
  const main = fs.readFileSync(path.join(appDir, 'main.js'), 'utf8')
  const index = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8')
  const preload = fs.readFileSync(path.join(appDir, 'login-preload.js'), 'utf8')

  assert.match(main, /let port = basePort/)
  assert.match(main, /port = await choosePort\(\{ basePort, host, log \}\)/)
  assert.match(main, /if \(url\?\.origin === webUrl/)
  assert.doesNotMatch(main, /probe\.once\('error'/)
  assert.match(main, /await bootWeb\(\)/)
  assert.match(main, /ipcMain\.handle\('status:retry'/)
  assert.match(preload, /retryBoot: \(\) => ipcRenderer\.invoke\('status:retry'\)/)
  assert.match(index, /id="retryBtn"/)
  assert.match(index, /window\.loginApi\.retryBoot\(\)/)
})
