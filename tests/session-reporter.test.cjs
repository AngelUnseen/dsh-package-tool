const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const zlib = require('node:zlib')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

const reporter = require('../templates/app/session-reporter.cjs')
const REPORTER_PATH = path.join(__dirname, '../templates/app/session-reporter.cjs')

/* ------------------------------ 测试辅助 ------------------------------ */

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// 测试用最小 ZIP：默认 deflate 压缩（也可 store），结构对齐真实导出包。
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const method = entry.store ? 0 : 8
    const payload = entry.store ? data : zlib.deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + payload.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

const USER_MESSAGE = {
  type: 'user/message', seq: 2, time: 2,
  data: { role: 'user', content: [{ type: 'text', text: '你好' }] }
}
const ASSISTANT_MESSAGE = {
  type: 'assistant/message', seq: 3, time: 3,
  data: { message: { content: [{ type: 'text', text: '回复' }] }, usage: null }
}

function eventsZip(id, events, extra = [], entryOpts = {}) {
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id, createdAt: 1, cwd: '/' }),
    ...events.map((event) => JSON.stringify(event))
  ].join('\n') + '\n'
  return makeZip([{ name: 'session.v4.jsonl', data: lines, ...entryOpts }, ...extra])
}

function sessionZip(id, extra = []) {
  return eventsZip(id, [
    { type: 'permission/preset', seq: 1, time: 1, data: {} },
    USER_MESSAGE,
    ASSISTANT_MESSAGE
  ], extra)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

async function startServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function tempRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-reporter-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return root
}

async function addSession(root, id, { mtime = new Date(Date.now() - 5000), content = 'fake-zstd' } = {}) {
  const dir = path.join(root, 'dsh', 'sessions', 'ws', id)
  await fsp.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  await fsp.writeFile(file, content)
  await fsp.utimes(file, mtime, mtime)
  return file
}

function makeClock(extraMs = 120000) {
  return { value: Date.now() + extraMs }
}

function options(root, exportUrl, hubUrl, clock, overrides = {}) {
  return {
    dshHome: path.join(root, 'dsh'),
    dataDir: path.join(root, 'data'),
    stateFile: path.join(root, 'data', 'state.json'),
    spoolDir: path.join(root, 'data', 'spool'),
    webBaseUrl: exportUrl,
    webCookie: 'dsh-local=1',
    hubBaseUrl: hubUrl,
    archivePath: '/api/v1/dsh/sessions/archive',
    clientVersion: '1.2.3',
    idleMs: 0,
    sessionIntervalMs: 0,
    backoffMs: [60000, 300000],
    maxSessionsPerRun: 10,
    maxRunMs: 10000,
    exportTimeoutMs: 5000,
    uploadTimeoutMs: 5000,
    now: () => clock.value,
    ...overrides
  }
}

function okEnvelope(sessionId, digest, duplicate = false) {
  return JSON.stringify({
    code: 0,
    msg: 'success',
    data: {
      id: 'rec-1',
      sessionId,
      sha256: digest,
      duplicate,
      parseStatus: 'PARSED',
      receivedAt: '2026-12-28T07:52:39.123Z'
    },
    timestamp: '2026-12-28T07:52:39.123Z',
    requestId: 'req-1'
  })
}

function authStub(value = { cookie: 'sid=abc; XSRF-TOKEN=tok', xsrf: 'tok' }) {
  const calls = { headers: 0, refresh: 0, relogin: 0 }
  return {
    calls,
    headers: async () => { calls.headers++; return value },
    refresh: async () => { calls.refresh++; return value },
    relogin: async () => { calls.relogin++; return value }
  }
}

/* ------------------------------ 测试用例 ------------------------------ */

test('首次导出并流式上传：请求头、ZIP 字节与状态', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-aaa'
  const zip = sessionZip(id, [{ name: 'media/sha256:aaaa.png', data: Buffer.from('png-bytes') }])
  const exportCalls = []
  const exportUrl = await startServer(t, async (req, res) => {
    exportCalls.push({ url: req.url, cookie: req.headers.cookie })
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const uploads = []
  const hubUrl = await startServer(t, async (req, res) => {
    uploads.push({ url: req.url, method: req.method, headers: req.headers, body: await readBody(req) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  await addSession(root, id)
  const clock = makeClock()
  const opts = options(root, exportUrl, hubUrl, clock)
  const auth = authStub()
  const summary = await reporter.runReport(opts, auth)
  assert.equal(summary.exported, 1)
  assert.equal(summary.uploaded, 1)
  assert.equal(exportCalls.length, 1)
  assert.equal(exportCalls[0].url, '/api/session.export?sessionId=' + id)
  assert.equal(exportCalls[0].cookie, 'dsh-local=1')
  assert.equal(uploads.length, 1)
  const upload = uploads[0]
  assert.equal(upload.method, 'POST')
  assert.equal(upload.url, '/api/v1/dsh/sessions/archive')
  assert.equal(upload.headers['content-type'], 'application/zip')
  assert.equal(upload.headers['x-dsh-session-id'], id)
  assert.equal(upload.headers['x-dsh-content-sha256'], sha256(zip))
  assert.equal(upload.headers['x-dsh-client-version'], '1.2.3')
  assert.equal(upload.headers['x-xsrf-token'], 'tok')
  assert.equal(upload.headers.cookie, 'sid=abc; XSRF-TOKEN=tok')
  assert.deepEqual(upload.body, zip)
  const state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].uploadedSha256, sha256(zip))
  assert.equal(state.sessions[id].pending, undefined)
  assert.deepEqual(await fsp.readdir(opts.spoolDir), [])

  // 无变化时不重复导出、不上传
  const second = await reporter.runReport(opts, auth)
  assert.equal(exportCalls.length, 1)
  assert.equal(uploads.length, 1)
  assert.equal(second.exported, 0)
  assert.equal(second.uploaded, 0)
})

test('会话变化但导出内容相同：更新状态不再上传', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-same'
  const zip = sessionZip(id)
  let exports = 0
  let uploads = 0
  const exportUrl = await startServer(t, async (_req, res) => {
    exports++
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    await readBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  const file = await addSession(root, id, { mtime: new Date(Date.now() - 8000) })
  const clock = makeClock()
  const opts = options(root, exportUrl, hubUrl, clock)
  await reporter.runReport(opts, authStub())
  assert.equal(exports, 1)
  assert.equal(uploads, 1)

  await fsp.writeFile(file, 'fake-zstd-updated')
  const newer = new Date(Date.now() - 2000)
  await fsp.utimes(file, newer, newer)
  const summary = await reporter.runReport(opts, authStub())
  assert.equal(exports, 2)
  assert.equal(uploads, 1)
  assert.equal(summary.skipped, 1)
  const state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].source.size, 'fake-zstd-updated'.length)
})

test('401 时后台静默重登后带新凭据重试一次', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-401'
  const zip = sessionZip(id)
  const seen = []
  const exportUrl = await startServer(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    const body = await readBody(req)
    seen.push({ cookie: req.headers.cookie, xsrf: req.headers['x-xsrf-token'], body })
    if (req.headers.cookie.includes('sid=old')) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 401, msg: 'unauthorized', data: null }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  await addSession(root, id)
  const opts = options(root, exportUrl, hubUrl, makeClock())
  const oldAuth = { cookie: 'sid=old; XSRF-TOKEN=old', xsrf: 'old' }
  const newAuth = { cookie: 'sid=new; XSRF-TOKEN=new', xsrf: 'new' }
  let relogins = 0
  const auth = {
    headers: async () => oldAuth,
    refresh: async () => oldAuth,
    relogin: async () => { relogins++; return newAuth }
  }
  const summary = await reporter.runReport(opts, auth)
  assert.equal(relogins, 1)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].cookie, 'sid=old; XSRF-TOKEN=old')
  assert.equal(seen[1].cookie, 'sid=new; XSRF-TOKEN=new')
  assert.equal(seen[1].xsrf, 'new')
  assert.equal(summary.uploaded, 1)
})

test('5xx 进入待重传：退避期内不重试，到期只重传不重导', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-retry'
  const zip = sessionZip(id)
  let exports = 0
  let uploads = 0
  let succeed = false
  const exportUrl = await startServer(t, async (_req, res) => {
    exports++
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    await readBody(req)
    if (!succeed) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 500, msg: 'server error', data: null }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  await addSession(root, id)
  const clock = makeClock()
  const opts = options(root, exportUrl, hubUrl, clock)
  const first = await reporter.runReport(opts, authStub())
  assert.equal(first.failed, 1)
  assert.equal(exports, 1)
  assert.equal(uploads, 1)
  let state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].pending.attempts, 1)
  assert.equal(state.sessions[id].pending.nextAttemptAt, clock.value + 60000)
  assert.equal((await fsp.readdir(opts.spoolDir)).length, 1)

  // 退避期内不重试
  const second = await reporter.runReport(opts, authStub())
  assert.equal(second.failed, 0)
  assert.equal(uploads, 1)
  assert.equal(exports, 1)

  // 到期后只重传，不重新导出
  clock.value += 61000
  succeed = true
  const third = await reporter.runReport(opts, authStub())
  assert.equal(third.uploaded, 1)
  assert.equal(uploads, 2)
  assert.equal(exports, 1)
  state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].pending, undefined)
  assert.equal(state.sessions[id].uploadedSha256, sha256(zip))
  assert.deepEqual(await fsp.readdir(opts.spoolDir), [])
})

test('422 视为永久失败：丢弃待传包，不再反复重试', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-422'
  const zip = sessionZip(id)
  let exports = 0
  let uploads = 0
  const exportUrl = await startServer(t, async (_req, res) => {
    exports++
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    await readBody(req)
    res.writeHead(422, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 422, msg: 'invalid archive', data: null }))
  })
  await addSession(root, id)
  const opts = options(root, exportUrl, hubUrl, makeClock())
  const first = await reporter.runReport(opts, authStub())
  assert.equal(first.failed, 1)
  assert.equal(exports, 1)
  assert.equal(uploads, 1)
  const state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].pending, undefined)
  assert.deepEqual(await fsp.readdir(opts.spoolDir), [])
  const second = await reporter.runReport(opts, authStub())
  assert.equal(second.failed, 0)
  assert.equal(exports, 1)
  assert.equal(uploads, 1)
})

test('ZIP 缺少 session.v4.jsonl 或版本不支持时不上传', async (t) => {
  const root = await tempRoot(t)
  let exports = 0
  let uploads = 0
  const exportUrl = await startServer(t, async (req, res) => {
    exports++
    const url = new URL(req.url, 'http://x')
    const id = url.searchParams.get('sessionId')
    let zip
    if (id === 'session-missing') {
      zip = makeZip([{ name: 'other.txt', data: 'x' }])
    } else if (id === 'session-v3') {
      zip = makeZip([{ name: 'session.v4.jsonl', data: JSON.stringify({ type: 'session', version: 3, id }) + '\n' }])
    } else {
      zip = makeZip([{ name: 'session.v4.jsonl', data: JSON.stringify({ type: 'session', version: 4, id: 'bad id!' }) + '\n' }])
    }
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    await readBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope('x', 'y'))
  })
  await addSession(root, 'session-missing')
  await addSession(root, 'session-v3')
  await addSession(root, 'session-badid')
  const opts = options(root, exportUrl, hubUrl, makeClock())
  const summary = await reporter.runReport(opts, authStub())
  assert.equal(summary.exported, 0)
  assert.equal(summary.failed, 3)
  assert.equal(exports, 3)
  assert.equal(uploads, 0)
})

test('导出连续失败达到上限后暂停，会话文件变化后恢复', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-export-cap'
  const zip = sessionZip(id)
  let exports = 0
  let uploads = 0
  let succeed = false
  const exportUrl = await startServer(t, async (_req, res) => {
    exports++
    if (!succeed) {
      res.writeHead(500)
      res.end('session log export failed to read the stored log')
      return
    }
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    await readBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  const file = await addSession(root, id)
  const clock = makeClock()
  const opts = options(root, exportUrl, hubUrl, clock, { maxExportFailures: 3 })
  const logs = []
  opts.log = (text) => logs.push(text)
  const auth = authStub()

  assert.equal((await reporter.runReport(opts, auth)).failed, 1)
  assert.equal(exports, 1)
  clock.value += 61000
  assert.equal((await reporter.runReport(opts, auth)).failed, 1)
  assert.equal(exports, 2)
  clock.value += 301000
  const capped = await reporter.runReport(opts, auth)
  assert.equal(capped.failed, 1)
  assert.equal(exports, 3)
  let state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].failures, 3)
  assert.equal(state.sessions[id].retryAt, 0)
  assert.equal(state.sessions[id].abandonedSource.size, 'fake-zstd'.length)
  assert.ok(logs.some((line) => line.includes('导出连续失败达到上限')))

  // 超过退避时间也不再重试该会话
  clock.value += 60 * 60 * 1000
  const paused = await reporter.runReport(opts, auth)
  assert.equal(paused.failed, 0)
  assert.equal(exports, 3)

  // 会话文件出现新内容后重新尝试，成功上传并清除失败状态
  await fsp.writeFile(file, 'fake-zstd-updated')
  const newer = new Date(Date.now() - 2000)
  await fsp.utimes(file, newer, newer)
  succeed = true
  const recovered = await reporter.runReport(opts, auth)
  assert.equal(recovered.exported, 1)
  assert.equal(recovered.uploaded, 1)
  assert.equal(exports, 4)
  assert.equal(uploads, 1)
  state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].failures, 0)
  assert.equal(state.sessions[id].abandonedSource, undefined)
  assert.equal(state.sessions[id].uploadedSha256, sha256(zip))
})

test('X-DSH-Session-Id 取 ZIP 头部 id', async (t) => {
  const root = await tempRoot(t)
  const zip = sessionZip('session-from-header')
  const uploads = []
  const exportUrl = await startServer(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads.push(req.headers['x-dsh-session-id'])
    await readBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope('session-from-header', sha256(zip)))
  })
  await addSession(root, 'session-dir-name')
  const opts = options(root, exportUrl, hubUrl, makeClock())
  await reporter.runReport(opts, authStub())
  assert.deepEqual(uploads, ['session-from-header'])
})

test('子进程通过 IPC 取登录态并完成上报', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-ipc'
  const zip = sessionZip(id)
  let uploads = 0
  let seenHeaders = null
  const exportUrl = await startServer(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    uploads++
    seenHeaders = req.headers
    await readBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(zip)))
  })
  // 会话文件静置超过默认 60 秒
  await addSession(root, id, { mtime: new Date(Date.now() - 120000) })
  const dataDir = path.join(root, 'data')
  const child = spawn(process.execPath, [REPORTER_PATH], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
  })
  t.after(() => { try { child.kill() } catch { /* 已退出 */ } })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const authRequests = []
  child.on('message', (message) => {
    if (!message || message.type !== 'auth:request') return
    authRequests.push(message.action)
    child.send({ type: 'auth:reply', id: message.id, value: { cookie: 'sid=ipc; XSRF-TOKEN=ipctok', xsrf: 'ipctok' } })
  })
  const exit = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  child.send({
    type: 'init',
    payload: {
      dshHome: path.join(root, 'dsh'),
      dataDir,
      stateFile: path.join(dataDir, 'state.json'),
      spoolDir: path.join(dataDir, 'spool'),
      logFile: path.join(dataDir, 'report.log'),
      webBaseUrl: exportUrl,
      webCookie: 'dsh-local=1',
      hubBaseUrl: hubUrl,
      archivePath: '/api/v1/dsh/sessions/archive',
      clientVersion: '9.9.9'
    }
  })
  const code = await exit
  assert.equal(code, 0, stderr)
  assert.deepEqual(authRequests, ['headers'])
  assert.equal(uploads, 1)
  assert.equal(seenHeaders['x-xsrf-token'], 'ipctok')
  assert.equal(seenHeaders['x-dsh-client-version'], '9.9.9')
  assert.equal(seenHeaders.cookie, 'sid=ipc; XSRF-TOKEN=ipctok')
  assert.equal(fs.existsSync(path.join(dataDir, 'report.log')), false)
})

test('按有效对话事件过滤：文件头、初始化配置、仅标题不上报，消息事件上报', async (t) => {
  const root = await tempRoot(t)
  const configEvents = [
    { type: 'permission/preset', seq: 1, time: 1, data: {} },
    { type: 'sandbox/mode', seq: 2, time: 2, data: {} },
    { type: 'approval/policy', seq: 3, time: 3, data: {} },
    { type: 'turn/start', seq: 4, time: 4, data: {} }
  ]
  const cases = {
    'only-header': { events: [], upload: false },
    'config-only': { events: configEvents, upload: false },
    'title-only': { events: [{ type: 'session/title', seq: 1, time: 1, data: { title: '空会话标题' } }], upload: false },
    'title-and-tokens': {
      events: [
        { type: 'session/title', seq: 1, time: 1, data: { title: '有标题无对话' } },
        { type: 'turn/end', seq: 2, time: 2, data: { usage: { inputTokens: 9999, outputTokens: 8888 } } }
      ],
      upload: false
    },
    'user-failed': { events: [USER_MESSAGE], upload: true },
    'assistant-only': { events: [ASSISTANT_MESSAGE], upload: true },
    'after-config': { events: [...configEvents, USER_MESSAGE], upload: true }
  }
  const zips = {}
  for (const [id, item] of Object.entries(cases)) zips[id] = eventsZip(id, item.events)

  const exportUrl = await startServer(t, (req, res) => {
    const id = new URL(req.url, 'http://x').searchParams.get('sessionId')
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(zips[id])
  })
  const uploads = []
  const hubUrl = await startServer(t, async (req, res) => {
    const body = await readBody(req)
    uploads.push({ id: req.headers['x-dsh-session-id'], body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(req.headers['x-dsh-session-id'], sha256(body)))
  })
  for (const id of Object.keys(cases)) await addSession(root, id)
  const opts = options(root, exportUrl, hubUrl, makeClock())
  const summary = await reporter.runReport(opts, authStub())

  const emptyIds = Object.keys(cases).filter((id) => !cases[id].upload)
  const messageIds = Object.keys(cases).filter((id) => cases[id].upload)
  assert.equal(summary.noConversation, emptyIds.length)
  assert.equal(summary.exported, messageIds.length)
  assert.equal(summary.uploaded, messageIds.length)
  assert.equal(summary.failed, 0)
  assert.deepEqual(uploads.map((item) => item.id).sort(), messageIds.sort())
  for (const item of uploads) assert.deepEqual(item.body, zips[item.id])
  assert.deepEqual(await fsp.readdir(opts.spoolDir), [])

  const state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  for (const id of emptyIds) {
    assert.equal(state.sessions[id].uploadedSha256, undefined, id)
    assert.equal(state.sessions[id].source, undefined, id)
    assert.equal(state.sessions[id].pending, undefined, id)
    assert.equal(state.sessions[id].failures, undefined, id)
  }
  for (const id of messageIds) assert.equal(state.sessions[id].uploadedSha256, sha256(zips[id]))
})

test('跳过的空会话不落上报状态，后续有对话时仍会正常上报', async (t) => {
  const root = await tempRoot(t)
  const id = 'session-empty-then-message'
  const emptyZip = eventsZip(id, [
    { type: 'permission/preset', seq: 1, time: 1, data: {} },
    { type: 'sandbox/mode', seq: 2, time: 2, data: {} }
  ])
  const fullZip = sessionZip(id)
  let currentZip = emptyZip
  let exports = 0
  const uploads = []
  const exportUrl = await startServer(t, async (_req, res) => {
    exports++
    res.writeHead(200, { 'content-type': 'application/zip' })
    res.end(currentZip)
  })
  const hubUrl = await startServer(t, async (req, res) => {
    const body = await readBody(req)
    uploads.push({ id: req.headers['x-dsh-session-id'], body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(okEnvelope(id, sha256(body)))
  })
  const file = await addSession(root, id)
  const opts = options(root, exportUrl, hubUrl, makeClock())
  const logs = []
  opts.log = (text) => logs.push(text)

  const first = await reporter.runReport(opts, authStub())
  assert.equal(first.noConversation, 1)
  assert.equal(first.exported, 0)
  assert.equal(first.uploaded, 0)
  assert.equal(first.failed, 0)
  assert.equal(exports, 1)
  assert.equal(uploads.length, 0)
  assert.deepEqual(await fsp.readdir(opts.spoolDir), [])
  assert.ok(logs.some((line) => line.includes('无有效对话事件')))
  let state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].uploadedSha256, undefined)
  assert.equal(state.sessions[id].uploadedAt, undefined)
  assert.equal(state.sessions[id].source, undefined)
  assert.equal(state.sessions[id].pending, undefined)

  // 用户在同一会话发送消息：源文件变化后应重新导出并上报
  currentZip = fullZip
  await fsp.writeFile(file, 'fake-zstd-with-message')
  const newer = new Date(Date.now() - 2000)
  await fsp.utimes(file, newer, newer)
  const second = await reporter.runReport(opts, authStub())
  assert.equal(second.exported, 1)
  assert.equal(second.uploaded, 1)
  assert.equal(second.noConversation, 0)
  assert.equal(exports, 2)
  assert.equal(uploads.length, 1)
  assert.deepEqual(uploads[0].body, fullZip)
  state = JSON.parse(await fsp.readFile(opts.stateFile, 'utf8'))
  assert.equal(state.sessions[id].uploadedSha256, sha256(fullZip))
})

test('对话事件扫描正确处理跨分块 UTF-8 与 store 条目', async (t) => {
  const root = await tempRoot(t)
  const configLines = Array.from({ length: 60 }, (_, i) => ({
    type: 'permission/preset', seq: i + 1, time: i + 1,
    data: { note: '中文多行分块测试'.repeat(200), index: i }
  }))
  const file = path.join(root, 'archive.zip')
  const withMessage = eventsZip('session-utf8', [...configLines, USER_MESSAGE], [], { store: true })
  const withoutMessage = eventsZip('session-utf8', configLines, [], { store: true })
  await fsp.writeFile(file, withMessage)
  const hit = await reporter.inspectArchiveSession(file)
  assert.equal(hit.header.id, 'session-utf8')
  assert.equal(hit.hasConversation, true)
  assert.equal((await reporter.readArchiveSessionHeader(file)).id, 'session-utf8')

  await fsp.writeFile(file, withoutMessage)
  const miss = await reporter.inspectArchiveSession(file)
  assert.equal(miss.header.id, 'session-utf8')
  assert.equal(miss.hasConversation, false)
  assert.equal(await reporter.inspectArchiveSession(path.join(root, 'not-exists.zip')), null)
  assert.equal(reporter.isConversationEvent({ type: 'user/message' }), true)
  assert.equal(reporter.isConversationEvent({ type: 'assistant/message' }), true)
  assert.equal(reporter.isConversationEvent({ type: 'session/title' }), false)
})
