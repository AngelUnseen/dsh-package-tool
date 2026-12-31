const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const autoUpdate = require('../templates/app/auto-update.cjs')
const updater = require('../templates/app/updater.cjs')

const flush = () => new Promise(resolve => setImmediate(resolve))
const HOUR = 60 * 60 * 1000
const MIN = 60 * 1000

function fakeClock(start = Date.parse('2026-12-31T10:00:00Z')) {
  let current = start
  let seq = 0
  const timers = new Map()
  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: current + Math.max(0, ms), fn })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    get size() { return timers.size },
    advance(ms) {
      const target = current + ms
      while (true) {
        let next = null
        for (const [id, item] of timers) {
          if (item.at <= target && (!next || item.at < next.at || (item.at === next.at && id < next.id))) {
            next = { id, ...item }
          }
        }
        if (!next) break
        timers.delete(next.id)
        current = next.at
        next.fn()
      }
      current = target
    },
    // 模拟休眠：时间前进但不触发期间到期的定时器，随后由 powerMonitor.resume 补查。
    jump(ms) { current += ms }
  }
}

function harness(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-update-'))
  const clock = overrides.clock || fakeClock()
  const stateFile = path.join(dir, 'auto-update-state.json')
  const calls = []
  const notices = []
  const logs = []
  let displayable = true
  let result = { version: '1.2.4', fileName: 'dsh-1.2.4-win-x64.exe', sizeBytes: 1024 }
  const scope = { baseUrl: 'https://hub.example', platform: 'win32', currentVersion: '1.2.3' }
  const scheduler = autoUpdate.createAutoUpdateScheduler({
    enabled: true,
    check: async (options) => {
      calls.push(options)
      if (typeof result === 'function') return result()
      if (result instanceof Error) throw result
      return result
    },
    stateFile,
    scope,
    log: message => logs.push(message),
    showNotice: version => notices.push(['show', version]),
    hideNotice: () => notices.push(['hide']),
    isDisplayable: () => displayable,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    random: () => 0,
    ...overrides
  })
  return {
    dir, clock, stateFile, calls, notices, logs, scheduler, scope,
    setResult(value) { result = value },
    setDisplayable(value) { displayable = value },
    cleanup() { scheduler.stop(); fs.rmSync(dir, { recursive: true, force: true }) }
  }
}

function envelope(data, code = 0, msg = 'success') {
  return { code, msg, data, timestamp: '2026-12-31T02:00:00Z', requestId: 'test' }
}

async function withServer(handler, run) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    return await run(baseUrl, requests)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('首次 30 秒静默查询、常驻每 6 小时加 0~5 分钟抖动、始终单个定时器', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  assert.equal(h.calls.length, 0)
  assert.equal(h.clock.size, 1)
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY - 1)
  await flush()
  assert.equal(h.calls.length, 0)
  h.clock.advance(1)
  await flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].timeout, autoUpdate.CHECK_TIMEOUT)
  assert.ok(h.calls[0].signal)
  assert.deepEqual(h.notices, [['show', '1.2.4']])
  assert.equal(h.clock.size, 1)
  h.clock.advance(autoUpdate.CHECK_INTERVAL - 1)
  await flush()
  assert.equal(h.calls.length, 1)
  h.clock.advance(1)
  await flush()
  assert.equal(h.calls.length, 2)
  assert.equal(h.clock.size, 1)

  const jitter = harness({ random: () => 1 })
  t.after(jitter.cleanup)
  jitter.scheduler.start()
  jitter.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.equal(jitter.calls.length, 1)
  jitter.clock.advance(autoUpdate.CHECK_INTERVAL + autoUpdate.CHECK_JITTER - 1)
  await flush()
  assert.equal(jitter.calls.length, 1)
  jitter.clock.advance(1)
  await flush()
  assert.equal(jitter.calls.length, 2)
})

test('网络异常只记日志并保留上次结果，15 分钟后重试一次，仍失败恢复正常周期', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.deepEqual(h.notices, [['show', '1.2.4']])
  h.setResult(new Error('ECONNREFUSED'))
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.notices, [['show', '1.2.4']], '异常不清除上次成功结果的提示')
  assert.match(h.logs.at(-1), /自动检查更新失败：ECONNREFUSED/)
  h.clock.advance(autoUpdate.RETRY_DELAY - 1)
  await flush()
  assert.equal(h.calls.length, 2)
  h.clock.advance(1)
  await flush()
  assert.equal(h.calls.length, 3)
  h.clock.advance(autoUpdate.CHECK_INTERVAL - 1)
  await flush()
  assert.equal(h.calls.length, 3, '第二次失败后应恢复正常周期')
  h.clock.advance(1)
  await flush()
  assert.equal(h.calls.length, 4)
  h.setResult({ version: '1.2.5' })
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.deepEqual(h.notices, [['show', '1.2.4'], ['show', '1.2.5']])
  h.setResult(new Error('断网'))
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.equal(h.calls.length, 6)
  h.clock.advance(autoUpdate.RETRY_DELAY)
  await flush()
  assert.equal(h.calls.length, 7, '成功后失败计数应重置，重新获得 15 分钟重试')
})

test('唤醒补查、连续聚焦与托盘恢复不重复发起请求', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.equal(h.calls.length, 1)

  h.clock.jump(autoUpdate.CHECK_INTERVAL - 10 * MIN)
  assert.equal(h.calls.length, 1, '休眠期间定时器不触发')
  h.scheduler.onResume()
  await flush()
  assert.equal(h.calls.length, 1, '未到期不补查')
  h.clock.jump(20 * MIN)
  h.scheduler.onResume()
  await flush()
  assert.equal(h.calls.length, 2, '休眠唤醒已到期时补查一次')
  for (let i = 0; i < 5; i++) {
    h.scheduler.onDisplayable()
    h.scheduler.onDisplayable()
    h.scheduler.onResume()
  }
  await flush()
  assert.equal(h.calls.length, 2, '连续聚焦不能重复请求')
  assert.equal(h.clock.size, 1)

  h.clock.jump(autoUpdate.CHECK_INTERVAL)
  for (let i = 0; i < 5; i++) h.scheduler.onDisplayable()
  await flush()
  assert.equal(h.calls.length, 3, '到期后连续聚焦只发一次请求')
})

test('延后记录跨重启生效、24 小时到期、换版本立即提示、版本撤回清除提示', async t => {
  const h = harness({ scope: { baseUrl: 'https://hub.example', platform: 'win32', currentVersion: '1.2.3' } })
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.deepEqual(h.notices, [['show', '1.2.4']])
  h.scheduler.snooze('1.2.4')
  assert.equal(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).version, '1.2.4')

  // 重启：同样的服务地址、平台和当前版本，延后仍生效。
  h.scheduler.stop()
  const reboot = harness({ scope: h.scope, stateFile: h.stateFile, clock: h.clock })
  t.after(reboot.cleanup)
  const shows = () => reboot.notices.filter(item => item[0] === 'show')
  reboot.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.deepEqual(shows(), [], '同一版本 24 小时内不主动提示（跨重启）')
  const remindAfter = JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).remindAfter
  h.clock.jump(remindAfter - h.clock.now() - 1)
  reboot.scheduler.refresh({ version: '1.2.4' })
  assert.deepEqual(shows(), [], '未到 24 小时仍不提示')
  h.clock.jump(1)
  reboot.scheduler.refresh({ version: '1.2.4' })
  assert.deepEqual(shows(), [['show', '1.2.4']], '24 小时到期后恢复提示')

  reboot.scheduler.snooze('1.2.4')
  reboot.setResult({ version: '1.2.5' })
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.deepEqual(shows().at(-1), ['show', '1.2.5'], '不同新版本不受延后限制')

  // 版本撤回：hasUpdate=false 时清除提示与延后记录。
  reboot.scheduler.snooze('1.2.5')
  reboot.setResult(null)
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.equal(reboot.notices.at(-1)[0], 'hide')
  await assert.rejects(fsp.access(reboot.stateFile))
  reboot.setResult({ version: '1.2.4' })
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.deepEqual(shows().at(-1), ['show', '1.2.4'])

  // 服务地址、平台、当前版本任一不同，延后记录隔离。
  for (const scope of [
    { ...h.scope, baseUrl: 'https://other.example' },
    { ...h.scope, platform: 'linux' },
    { ...h.scope, currentVersion: '1.2.4' }
  ]) {
    const other = harness({ scope })
    t.after(other.cleanup)
    const state = autoUpdate.loadState(h.stateFile, scope)
    assert.equal(state, null)
    assert.equal(autoUpdate.scopeKey(scope) === autoUpdate.scopeKey(h.scope), false)
  }
})

test('延后记录损坏或无法写入不影响启动，退出清理定时器并忽略迟到结果', async t => {
  const h = harness()
  t.after(h.cleanup)
  fs.writeFileSync(h.stateFile, '{broken')
  const state = autoUpdate.loadState(h.stateFile, h.scope)
  assert.equal(state, null)
  h.scheduler.start()
  h.scheduler.snooze('1.2.4')
  assert.ok(fs.existsSync(h.stateFile))
  autoUpdate.saveState(path.join(h.dir, 'missing-dir', 'state.json'), h.scope,
    { version: '1.2.4', remindAfter: Date.now() + 1000 }, () => {})
  fs.rmSync(h.stateFile)
  fs.mkdirSync(h.stateFile)
  autoUpdate.saveState(h.stateFile, h.scope, { version: '1.2.4', remindAfter: Date.now() + 1000 }, () => {})

  let resolveCheck
  const late = harness({
    check: () => new Promise(resolve => { resolveCheck = resolve })
  })
  t.after(late.cleanup)
  late.scheduler.start()
  late.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  late.scheduler.stop()
  assert.equal(late.clock.size, 0)
  resolveCheck({ version: '1.2.9' })
  await flush()
  assert.deepEqual(late.notices, [['hide']], 'stopping 后忽略迟到结果')
})

test('暂停下载安装期间不检查，恢复后重新开始周期，手动结果同步刷新提示', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.equal(h.calls.length, 1)
  h.scheduler.setPaused(true)
  h.clock.advance(12 * HOUR)
  await flush()
  assert.equal(h.calls.length, 1, '下载及安装期间暂停自动检查')
  assert.equal(h.clock.size, 0)
  h.scheduler.setPaused(false)
  assert.equal(h.clock.size, 1)
  h.clock.advance(autoUpdate.CHECK_INTERVAL - 1)
  await flush()
  assert.equal(h.calls.length, 1)
  h.clock.advance(1)
  await flush()
  assert.equal(h.calls.length, 2)

  h.setDisplayable(false)
  h.setResult({ version: '1.3.0' })
  h.scheduler.refresh(null)
  assert.equal(h.scheduler.discoveredVersion, '')
  h.scheduler.refresh({ version: '1.3.0' })
  assert.equal(h.scheduler.discoveredVersion, '1.3.0')
  h.setDisplayable(true)
  h.scheduler.onDisplayable()
  assert.deepEqual(h.notices.at(-1), ['show', '1.3.0'])
})

test('自动与手动查询共享进行中的 Promise，只发一次请求，15 秒总超时中止请求', async () => {
  let slow = false
  await withServer((req, res) => {
    if (slow) return // 故意不响应以验证总超时与中止
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(envelope({
      hasUpdate: true,
      version: '1.2.4',
      downloadUrl: 'http://127.0.0.1/api/v1/client-downloads/12/file',
      sha256: crypto.createHash('sha256').update('installer').digest('hex'),
      fileName: 'dsh-client-1.2.4-win-x64.exe',
      sizeBytes: 9
    })))
  }, async (baseUrl, requests) => {
    const query = autoUpdate.createUpdateQuery({
      getBaseUrl: () => baseUrl,
      getPlatform: () => 'win32',
      getCurrentVersion: () => '1.2.3',
      isStopped: () => false,
      updater
    })
    const [auto, manual] = await Promise.all([
      query({ signal: new AbortController().signal, timeout: autoUpdate.CHECK_TIMEOUT }),
      query()
    ])
    assert.equal(requests.length, 1)
    assert.equal(auto.version, '1.2.4')
    assert.equal(manual.version, '1.2.4')
    slow = true
    await assert.rejects(query({ timeout: 80 }), /超时|abort|中止/i)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 40)
    await assert.rejects(query({ signal: controller.signal }), /abort|中止/i)
  })
})

test('共享查询层统一设置 15 秒默认超时，手动先发起的并发复用同样受保护且不影响下载', async t => {
  const seen = []
  const query = autoUpdate.createUpdateQuery({
    getBaseUrl: () => 'https://hub.example',
    getPlatform: () => 'win32',
    getCurrentVersion: () => '1.2.3',
    isStopped: () => false,
    updater: {
      checkUpdate: options => {
        seen.push(options)
        return Promise.resolve({ version: '1.2.4' })
      }
    }
  })
  const [manual, auto] = await Promise.all([query(), query({ timeout: autoUpdate.CHECK_TIMEOUT })])
  assert.equal(seen.length, 1, '手动先发起时自动检查复用同一请求')
  assert.equal(seen[0].timeout, autoUpdate.CHECK_TIMEOUT, '默认具备 15 秒超时保护')
  assert.equal(manual.version, '1.2.4')
  assert.equal(auto.version, '1.2.4')
  await query({ timeout: 80 })
  assert.equal(seen[1].timeout, 80, '显式超时仍可覆盖默认值')
  await query({ timeout: 0 })
  assert.equal(seen[2].timeout, autoUpdate.CHECK_TIMEOUT, '无效超时回退到默认 15 秒')

  // 真实接口：手动先发起查询（带默认超时），同时下载安装包不受检查超时设置影响。
  const payload = Buffer.from('installer-bytes-unchanged')
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
  let baseUrl
  await withServer((req, res) => {
    if (req.url.startsWith('/file')) {
      res.end(payload)
      return
    }
    setTimeout(() => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(envelope({
        hasUpdate: true,
        version: '1.2.4',
        downloadUrl: baseUrl + '/file',
        sha256,
        fileName: 'dsh-1.2.4-win-x64.exe',
        sizeBytes: payload.length
      })))
    }, 100)
  }, async (url, requests) => {
    baseUrl = url
    const spy = []
    const realQuery = autoUpdate.createUpdateQuery({
      getBaseUrl: () => baseUrl,
      getPlatform: () => 'win32',
      getCurrentVersion: () => '1.2.3',
      isStopped: () => false,
      updater: {
        checkUpdate: options => {
          spy.push(options)
          return updater.checkUpdate(options)
        }
      }
    })
    const info = await realQuery()
    const download = await updater.downloadInstaller({
      url: baseUrl + '/file',
      destPath: path.join(os.tmpdir(), 'dsh-query-download-' + crypto.randomUUID() + '.exe'),
      sha256,
      sizeBytes: payload.length
    })
    t.after(() => fsp.rm(download.path, { force: true }))
    assert.equal(spy[0].timeout, autoUpdate.CHECK_TIMEOUT)
    assert.equal(requests.length, 2, '检查与下载各发一次请求')
    assert.equal(download.bytes, payload.length)
    assert.equal(download.sha256, sha256)
    assert.equal(info.version, '1.2.4')
  })
})

test('已发现未处理的新版本在提示隐藏与恢复后保留，只有延后、撤回或升级完成才清除', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.deepEqual(h.notices, [['show', '1.2.4']])
  assert.equal(h.scheduler.discoveredVersion, '1.2.4')

  // 工作台隐藏、托盘恢复、关于窗口关闭：主进程会关闭提示视图，但调度层状态必须保留。
  h.setDisplayable(false)
  h.scheduler.onDisplayable()
  assert.equal(h.scheduler.discoveredVersion, '1.2.4')
  h.setDisplayable(true)
  h.scheduler.onDisplayable()
  h.scheduler.onDisplayable()
  assert.deepEqual(h.notices, [['show', '1.2.4'], ['show', '1.2.4'], ['show', '1.2.4']])
  assert.equal(h.scheduler.discoveredVersion, '1.2.4')

  // 检查失败也不丢失上次已发现的版本。
  h.setResult(new Error('断网'))
  h.clock.advance(autoUpdate.CHECK_INTERVAL)
  await flush()
  assert.equal(h.scheduler.discoveredVersion, '1.2.4')

  // 下载安装期间暂停检查只隐藏提示，暂停结束后恢复展示。
  h.scheduler.setPaused(true)
  assert.equal(h.notices.at(-1)[0], 'hide')
  assert.equal(h.scheduler.discoveredVersion, '1.2.4')
  h.scheduler.setPaused(false)
  assert.deepEqual(h.notices.at(-1), ['show', '1.2.4'])

  // 用户主动延后后才清除已发现状态并持久化。
  h.scheduler.snooze('1.2.4')
  assert.equal(h.scheduler.discoveredVersion, '')
  assert.equal(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).version, '1.2.4')
  h.scheduler.onDisplayable()
  assert.equal(h.notices.at(-1)[0], 'hide')

  // 服务端撤回版本清除提示与延后记录。
  h.setResult(null)
  h.scheduler.refresh(null)
  await assert.rejects(fsp.access(h.stateFile))
  h.scheduler.refresh({ version: '1.2.6' })
  assert.deepEqual(h.notices.at(-1), ['show', '1.2.6'])
  // 完成升级时清除已发现状态与延后记录并停止调度。
  h.scheduler.snooze('1.2.6')
  h.scheduler.refresh({ version: '1.2.7' })
  h.scheduler.clear()
  assert.equal(h.scheduler.discoveredVersion, '')
  assert.equal(h.scheduler.stopped, true)
  await assert.rejects(fsp.access(h.stateFile))
  h.setDisplayable(true)
  h.scheduler.onDisplayable()
  assert.equal(h.notices.at(-1)[0], 'hide')
})

test('提示展示期间发现更高版本时刷新提示版本号，过期延后不误清新版本', async t => {
  const h = harness()
  t.after(h.cleanup)
  h.scheduler.start()
  h.clock.advance(autoUpdate.FIRST_CHECK_DELAY)
  await flush()
  assert.deepEqual(h.notices, [['show', '1.2.4']])

  h.setResult({ version: '1.2.5' })
  h.scheduler.refresh({ version: '1.2.5' })
  assert.deepEqual(h.notices.at(-1), ['show', '1.2.5'], '提示中的版本号应刷新为更高版本')
  assert.equal(h.scheduler.discoveredVersion, '1.2.5')

  // 来自旧提示的延后动作不应清除已发现的更高版本。
  h.scheduler.snooze('1.2.4')
  assert.equal(h.scheduler.discoveredVersion, '1.2.5')
  h.setDisplayable(false)
  h.setDisplayable(true)
  h.scheduler.onDisplayable()
  assert.deepEqual(h.notices.at(-1), ['show', '1.2.5'])

  h.scheduler.snooze('1.2.5')
  assert.equal(h.scheduler.discoveredVersion, '')
  assert.equal(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).version, '1.2.5')
})

test('hasUpdate=false 但携带包信息时不提示，且返回 null', async () => {
  await withServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(envelope({
      hasUpdate: false,
      version: '1.2.4',
      downloadUrl: 'http://127.0.0.1/api/v1/client-downloads/12/file',
      sha256: 'a'.repeat(64),
      fileName: 'dsh-client-1.2.4-win-x64.exe',
      sizeBytes: 9
    })))
  }, async baseUrl => {
    const info = await updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.4' })
    assert.equal(info, null)
  })
})
