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

// 测试用最小 ZIP：条目用 deflate 压缩，结构对齐真实导出包。
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const compressed = zlib.deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + compressed.length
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

function sessionZip(id, extra = []) {
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id, createdAt: 1, cwd: '/' }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } })
  ].join('\n') + '\n'
  return makeZip([{ name: 'session.v4.jsonl', data: lines }, ...extra])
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
