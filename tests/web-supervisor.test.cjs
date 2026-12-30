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
  assert.deepEqual(WEB_RESTART_DELAYS, [1000, 3000, 8000])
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
  assert.match(main, /if \(!webReady \|\| webRestarts >= MAX_WEB_RESTARTS\)/)
  assert.match(main, /await bootWeb\(\)/)
  assert.match(main, /ipcMain\.handle\('status:retry'/)
  assert.match(preload, /retryBoot: \(\) => ipcRenderer\.invoke\('status:retry'\)/)
  assert.match(index, /id="retryBtn"/)
  assert.match(index, /window\.loginApi\.retryBoot\(\)/)
})
