'use strict'

// 验证 3：端到端原型——壳层扫描会话目录 → 调本地 dsh web 导出 ZIP →
// 带登录态上传到内网采集接口（此处用本进程 mock）→ 本地游标去重 → 失败重试。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { parseArgs } = require('./lib/args.cjs')
const { resolveDshHome, listSessions, readHeader } = require('./lib/session-store.cjs')
const { loginWithToken, requestExport } = require('./lib/dsh-client.cjs')
const { listEntries, extractEntry } = require('./lib/zip-utils.cjs')

const IDENTITY = { id: 'employee-verify', tenant: 'internal' }

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return { cursor: {}, uploaded: [] } }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

// mock 采集服务：校验身份、校验归档、前两次请求返回 503 以验证重试。
function startCollector() {
  const received = []
  const attempts = {}
  const server = http.createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    const match = /^\/api\/v1\/dsh\/sessions\/([^/]+)\/archive$/.exec(req.url || '')
    if (!match || req.method !== 'POST') return send(404, { error: 'not found' })
    if (req.headers['x-dsh-identity'] !== IDENTITY.id + '@' + IDENTITY.tenant) {
      return send(401, { error: 'unauthenticated' })
    }
    const sessionId = decodeURIComponent(match[1])
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      attempts[sessionId] = (attempts[sessionId] || 0) + 1
      if (attempts[sessionId] <= 2) return send(503, { error: 'temporary unavailable' })
      try {
        const entries = listEntries(body)
        const log = entries.find(e => !e.name.includes('/') && /^session(\.v\d+)?\.jsonl$/.test(e.name))
        if (!log) return send(422, { error: 'missing session log' })
        const header = JSON.parse(extractEntry(body, log).toString('utf8').split('\n')[0])
        if (header.type !== 'session' || header.id !== sessionId) return send(422, { error: 'session id mismatch' })
        const digest = sha256(body)
        if (req.headers['x-content-sha256'] !== digest) return send(422, { error: 'digest mismatch' })
        received.push({ sessionId, bytes: body.length, sha256: digest, entries: entries.length, attempts: attempts[sessionId] })
        send(200, { ok: true })
      } catch (error) {
        send(422, { error: error.message })
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      url: 'http://127.0.0.1:' + server.address().port,
      received,
      attempts,
      close: () => new Promise(done => server.close(done))
    }))
  })
}

async function uploadWithRetry(collectorUrl, sessionId, zip, { maxAttempts = 5 } = {}) {
  const digest = sha256(zip)
  let lastError = ''
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(collectorUrl + '/api/v1/dsh/sessions/' + encodeURIComponent(sessionId) + '/archive', {
      method: 'POST',
      headers: {
        'content-type': 'application/zip',
        'x-dsh-identity': IDENTITY.id + '@' + IDENTITY.tenant,
        'x-content-sha256': digest
      },
      body: zip,
      signal: AbortSignal.timeout(30000)
    })
    if (res.status === 200) return { ok: true, attempts: attempt, digest }
    lastError = 'HTTP ' + res.status
    await res.body?.cancel()
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 30 * attempt))
  }
  return { ok: false, attempts: maxAttempts, error: lastError }
}

// 壳层 reporter 原型：按会话文件大小 + mtime + 内容哈希去重，逐会话导出并上传。
async function runPass({ baseUrl, token, dshHome, stateFile, collectorUrl, limit, includeDescendants }) {
  const cookie = await loginWithToken(baseUrl, token)
  const state = readState(stateFile)
  const sessions = listSessions(dshHome)
  const roots = []
  for (const session of sessions) {
    try {
      const header = readHeader(session)
      if (header.origin !== 'subagent' && !header.parentSession) roots.push(session)
    } catch { /* 跳过无法解析的会话 */ }
  }
  const selected = roots.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit)
  const result = { scanned: sessions.length, roots: roots.length, selected: selected.map(s => s.id), uploaded: [], skipped: [], failed: [] }
  for (const session of selected) {
    const prev = state.cursor[session.id]
    if (prev && prev.bytes === session.bytes && prev.mtimeMs === session.mtimeMs) {
      result.skipped.push({ id: session.id, reason: 'unchanged' })
      continue
    }
    const exported = await requestExport(baseUrl, session.id, { cookie, includeDescendants })
    if (exported.status !== 200) {
      result.failed.push({ id: session.id, error: 'export HTTP ' + exported.status })
      continue
    }
    const digest = sha256(exported.body)
    if (prev && prev.sha256 === digest) {
      state.cursor[session.id] = { ...prev, bytes: session.bytes, mtimeMs: session.mtimeMs }
      writeState(stateFile, state)
      result.skipped.push({ id: session.id, reason: 'same-content' })
      continue
    }
    const uploaded = await uploadWithRetry(collectorUrl, session.id, exported.body)
    if (!uploaded.ok) {
      result.failed.push({ id: session.id, error: uploaded.error })
      continue
    }
    state.cursor[session.id] = { bytes: session.bytes, mtimeMs: session.mtimeMs, sha256: digest, uploadedAt: new Date().toISOString() }
    state.uploaded.push({ sessionId: session.id, bytes: exported.body.length, sha256: digest })
    writeState(stateFile, state)
    result.uploaded.push({ id: session.id, bytes: exported.body.length, sha256: digest, attempts: uploaded.attempts })
  }
  return result
}

async function main() {
  const args = parseArgs()
  const baseUrl = args['base-url']
  const token = args.token
  if (!baseUrl || !token) throw new Error('需要 --base-url 与 --token')
  const dshHome = resolveDshHome(args['dsh-home'])
  const limit = Number(args.limit || 3)
  const includeDescendants = args['include-descendants'] === 'true'
  const spoolDir = args['spool-dir'] ? path.resolve(args['spool-dir']) : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upload-verify-'))
  const stateFile = path.join(spoolDir, 'state.json')
  const collector = await startCollector()
  try {
    const pass1 = await runPass({ baseUrl, token, dshHome, stateFile, collectorUrl: collector.url, limit, includeDescendants })
    const pass2 = await runPass({ baseUrl, token, dshHome, stateFile, collectorUrl: collector.url, limit, includeDescendants })
    const summary = {
      collectorUrl: collector.url,
      spoolDir,
      pass1,
      pass2,
      collector: {
        accepted: collector.received.length,
        received: collector.received,
        attempts: collector.attempts
      },
      checks: {
        uploadedAtLeastOne: pass1.uploaded.length > 0,
        retryExercised: collector.received.every(r => r.attempts === 3),
        secondPassSkippedAll: pass2.uploaded.length === 0 && pass2.skipped.length === pass1.uploaded.length,
        noFailures: pass1.failed.length === 0 && pass2.failed.length === 0
      }
    }
    console.log(JSON.stringify(summary, null, 2))
    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
      fs.writeFileSync(args.out, JSON.stringify(summary, null, 2) + '\n')
    }
    if (!Object.values(summary.checks).every(Boolean)) process.exitCode = 1
  } finally {
    await collector.close()
  }
}

main().catch(error => { console.error(error.message || error); process.exitCode = 1 })
