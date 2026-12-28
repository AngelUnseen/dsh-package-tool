'use strict'

// 一次性会话归档上报进程。
// 由壳层在登录完成后按周期拉起，完成一轮后退出：扫描会话变化 → 调本机 dsh web 导出 ZIP
// → 校验 ZIP 头部 → 算 sha256 → 流式上传到 DSHHub。失败只记本地状态稍后重试，不触碰界面。
// 依赖 IPC 与壳层交互登录态（Cookie / XSRF / 静默重登），自身不读取凭据文件。

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const zlib = require('node:zlib')
const { Transform, pipeline } = require('node:stream')

const STATE_VERSION = 1
const ARCHIVE_ENTRY = 'session.v4.jsonl'
const SESSION_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/
const DEFAULTS = {
  idleMs: 60 * 1000,
  sessionIntervalMs: 5 * 60 * 1000,
  backoffMs: [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000],
  maxSessionsPerRun: 10,
  maxRunMs: 60 * 1000,
  spoolLimitBytes: 50 * 1024 * 1024,
  exportTimeoutMs: 60 * 1000,
  uploadTimeoutMs: 5 * 60 * 1000
}

function endpoint(base, endpointPath) {
  const root = String(base || '').replace(/\/+$/, '')
  const suffix = String(endpointPath || '')
  return root + (suffix.startsWith('/') ? suffix : '/' + suffix)
}

function backoffMs(opts, attempts) {
  const list = Array.isArray(opts.backoffMs) && opts.backoffMs.length ? opts.backoffMs : DEFAULTS.backoffMs
  return list[Math.min(Math.max(attempts - 1, 0), list.length - 1)]
}

function spoolName(sessionId) {
  return crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 24) + '.zip'
}

/* ------------------------------ 会话发现 ------------------------------ */

function pickSessionFile(dir) {
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  let best = null
  for (const name of names) {
    const match = SESSION_FILE_RE.exec(name)
    if (!match) continue
    const version = match[1] ? Number(match[1]) : 0
    const compressed = Boolean(match[2])
    if (!best || version > best.version || (version === best.version && compressed && !best.compressed)) {
      best = { name, file: path.join(dir, name), version, compressed }
    }
  }
  return best
}

function listSessions(dshHome) {
  const root = path.join(String(dshHome || ''), 'sessions')
  let workspaces
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const sessions = []
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const workspaceDir = path.join(root, workspace.name)
    let dirs
    try {
      dirs = fs.readdirSync(workspaceDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      const dir = path.join(workspaceDir, entry.name)
      const current = pickSessionFile(dir)
      if (!current) continue
      let stat
      try {
        stat = fs.statSync(current.file)
      } catch {
        continue
      }
      sessions.push({ id: entry.name, dir, file: current, size: stat.size, mtimeMs: stat.mtimeMs })
    }
  }
  return sessions
}

/* ------------------------------ 状态文件 ------------------------------ */

async function loadState(stateFile) {
  try {
    const raw = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
    if (raw && raw.version === STATE_VERSION && raw.sessions && typeof raw.sessions === 'object') return raw
  } catch { /* 首次运行或文件损坏时重建 */ }
  return { version: STATE_VERSION, sessions: {} }
}

async function saveState(stateFile, state) {
  await fsp.mkdir(path.dirname(stateFile), { recursive: true }).catch(() => {})
  const temp = stateFile + '.' + process.pid + '.tmp'
  try {
    await fsp.writeFile(temp, JSON.stringify(state, null, 2), 'utf8')
    await fsp.rename(temp, stateFile)
  } catch {
    await fsp.rm(temp, { force: true }).catch(() => {})
  }
}

/* ------------------------------ ZIP 头部校验 ------------------------------ */

async function readFirstLine(filePath, start, length, method) {
  return new Promise((resolve) => {
    let settled = false
    let source = null
    let stream = null
    const timer = setTimeout(() => finish(null), 5000)
    timer.unref?.()
    function finish(value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { source?.destroy() } catch { /* 忽略 */ }
      try { if (stream && stream !== source) stream.destroy() } catch { /* 忽略 */ }
      resolve(value)
    }
    try {
      source = fs.createReadStream(filePath, { start, end: start + Math.max(length, 1) - 1 })
    } catch {
      finish(null)
      return
    }
    if (method === 8) {
      stream = source.pipe(zlib.createInflateRaw())
      source.on('error', () => finish(null))
    } else if (method === 0) {
      stream = source
    } else {
      finish(null)
      return
    }
    const chunks = []
    let total = 0
    stream.on('data', (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      const buf = Buffer.concat(chunks)
      const newline = buf.indexOf(0x0a)
      if (newline >= 0) {
        finish(buf.subarray(0, newline).toString('utf8').replace(/\r$/, ''))
      } else if (total > 4 * 1024 * 1024) {
        finish(null)
      }
    })
    stream.on('end', () => {
      const buf = Buffer.concat(chunks)
      const newline = buf.indexOf(0x0a)
      finish(buf.subarray(0, newline >= 0 ? newline : buf.length).toString('utf8').replace(/\r$/, ''))
    })
    stream.on('error', () => finish(null))
  })
}

// 读取 ZIP 根目录 session.v4.jsonl 的首行 header；不是合法 v4 会话包返回 null。
async function readArchiveSessionHeader(filePath) {
  let handle = null
  try {
    handle = await fsp.open(filePath, 'r')
    const stat = await handle.stat()
    if (stat.size < 22) return null
    const tailLength = Math.min(stat.size, 66 * 1024)
    const tail = Buffer.alloc(tailLength)
    await handle.read(tail, 0, tailLength, stat.size - tailLength)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return null
    const count = tail.readUInt16LE(eocd + 10)
    const centralSize = tail.readUInt32LE(eocd + 12)
    const centralOffset = tail.readUInt32LE(eocd + 16)
    if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) return null
    if (centralSize > 16 * 1024 * 1024 || centralOffset + centralSize > stat.size) return null
    const central = Buffer.alloc(centralSize)
    await handle.read(central, 0, centralSize, centralOffset)
    await handle.close()
    handle = null

    let target = null
    let pos = 0
    for (let i = 0; i < count; i++) {
      if (pos + 46 > central.length || central.readUInt32LE(pos) !== 0x02014b50) return null
      const method = central.readUInt16LE(pos + 10)
      const compressedSize = central.readUInt32LE(pos + 20)
      const nameLength = central.readUInt16LE(pos + 28)
      const extraLength = central.readUInt16LE(pos + 30)
      const commentLength = central.readUInt16LE(pos + 32)
      const localOffset = central.readUInt32LE(pos + 42)
      const name = central.toString('utf8', pos + 46, pos + 46 + nameLength)
      if (name === ARCHIVE_ENTRY) target = { method, compressedSize, localOffset }
      pos += 46 + nameLength + extraLength + commentLength
    }
    if (!target || target.compressedSize === 0xffffffff || target.localOffset === 0xffffffff) return null

    const local = Buffer.alloc(30)
    const localHandle = await fsp.open(filePath, 'r')
    try {
      await localHandle.read(local, 0, 30, target.localOffset)
    } finally {
      await localHandle.close()
    }
    if (local.readUInt32LE(0) !== 0x04034b50) return null
    const dataStart = target.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    if (dataStart + target.compressedSize > stat.size) return null

    const line = await readFirstLine(filePath, dataStart, target.compressedSize, target.method)
    if (!line) return null
    const header = JSON.parse(line)
    if (!header || header.type !== 'session' || header.version !== 4) return null
    if (typeof header.id !== 'string' || !SESSION_ID_RE.test(header.id)) return null
    return header
  } catch {
    if (handle) await handle.close().catch(() => {})
    return null
  }
}

/* ------------------------------ 本地导出 ------------------------------ */

function downloadZip(urlString, headers, destPath, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let request
    try {
      request = (new URL(urlString).protocol === 'https:' ? https : http).request(urlString, {
        method: 'GET',
        headers: { ...headers, Accept: 'application/zip' }
      })
    } catch (error) {
      done({ ok: false, error: error.message })
      return
    }
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    request.on('error', (error) => {
      fsp.rm(destPath, { force: true }).catch(() => {})
      done({ ok: false, error: error.code || error.message })
    })
    request.on('response', (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        response.on('end', () => done({ ok: false, status: response.statusCode }))
        response.on('error', () => done({ ok: false, status: response.statusCode }))
        return
      }
      const hash = crypto.createHash('sha256')
      let bytes = 0
      const hasher = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk)
          bytes += chunk.length
          callback(null, chunk)
        }
      })
      const output = fs.createWriteStream(destPath)
      pipeline(response, hasher, output, (error) => {
        if (error) {
          fsp.rm(destPath, { force: true }).catch(() => {})
          done({ ok: false, error: error.code || error.message })
          return
        }
        done({ ok: true, bytes, sha256: hash.digest('hex') })
      })
    })
    request.end()
  })
}

async function exportSession(opts, session, log) {
  if (!opts.webBaseUrl || !opts.webCookie) return null
  await fsp.mkdir(opts.spoolDir, { recursive: true }).catch(() => {})
  const name = spoolName(session.id)
  const partPath = path.join(opts.spoolDir, name + '.part')
  const finalPath = path.join(opts.spoolDir, name)
  const url = endpoint(opts.webBaseUrl, '/api/session.export') + '?sessionId=' + encodeURIComponent(session.id)
  const result = await downloadZip(url, { Cookie: opts.webCookie }, partPath, opts.exportTimeoutMs)
  if (!result.ok) {
    await fsp.rm(partPath, { force: true }).catch(() => {})
    log(`导出失败 session=${session.id} status=${result.status ?? result.error}`)
    return null
  }
  const header = await readArchiveSessionHeader(partPath)
  if (!header) {
    await fsp.rm(partPath, { force: true }).catch(() => {})
    log(`导出包不合法 session=${session.id}`)
    return null
  }
  try {
    await fsp.rename(partPath, finalPath)
  } catch {
    await fsp.rm(partPath, { force: true }).catch(() => {})
    log(`导出包落盘失败 session=${session.id}`)
    return null
  }
  return { path: finalPath, spool: name, sha256: result.sha256, bytes: result.bytes, sessionId: header.id }
}

/* ------------------------------ DSHHub 上传 ------------------------------ */

function postArchive(urlString, headers, filePath, size, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let request
    try {
      request = (new URL(urlString).protocol === 'https:' ? https : http).request(urlString, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/zip', 'Content-Length': String(size) }
      })
    } catch (error) {
      done({ ok: false, error: error.message })
      return
    }
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    request.on('error', (error) => done({ ok: false, error: error.code || error.message }))
    request.on('response', (response) => {
      const chunks = []
      let total = 0
      response.on('data', (chunk) => {
        if (total < 65536) {
          chunks.push(chunk)
          total += chunk.length
        }
      })
      response.on('end', () => {
        let body = null
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch { /* 非 JSON 响应按失败处理 */ }
        done({ ok: false, status: response.statusCode, body })
      })
      response.on('error', () => done({ ok: false, status: response.statusCode || 0 }))
    })
    const source = fs.createReadStream(filePath)
    source.on('error', (error) => {
      request.destroy()
      done({ ok: false, error: error.code || error.message })
    })
    source.pipe(request)
  })
}

function isSuccess(result) {
  return result.status === 200 && result.body && result.body.code === 0 &&
    result.body.data && typeof result.body.data === 'object'
}

function validAuth(value) {
  return Boolean(value && typeof value.cookie === 'string' && value.cookie &&
    typeof value.xsrf === 'string' && value.xsrf)
}

async function authFrom(auth, action) {
  try {
    const value = await auth[action]()
    return validAuth(value) ? value : null
  } catch {
    return null
  }
}

async function attemptUpload(opts, auth, pending, spoolPath, log) {
  const url = endpoint(opts.hubBaseUrl, opts.archivePath || '/api/v1/dsh/sessions/archive')
  const send = (credentials) => {
    const headers = {
      Cookie: credentials.cookie,
      'X-XSRF-TOKEN': credentials.xsrf,
      'X-DSH-Session-Id': pending.sessionId,
      'X-DSH-Content-Sha256': pending.sha256
    }
    if (opts.clientVersion) headers['X-DSH-Client-Version'] = String(opts.clientVersion)
    return postArchive(url, headers, spoolPath, pending.size, opts.uploadTimeoutMs)
  }
  let credentials = await authFrom(auth, 'headers')
  if (!credentials) {
    log(`缺少登录态 session=${pending.sessionId}`)
    return 'retry'
  }
  let result = await send(credentials)
  let refreshed = false
  let relogged = false
  for (let i = 0; i < 3 && !isSuccess(result); i++) {
    if (result.status === 401 && !relogged) {
      // 登录过期：后台静默重新登录后带新 Cookie 重试一次。
      relogged = true
      const next = await authFrom(auth, 'relogin')
      if (!next) break
      credentials = next
      result = await send(credentials)
      continue
    }
    if (result.status === 403 && !refreshed) {
      refreshed = true
      const next = await authFrom(auth, 'refresh')
      if (!next) break
      credentials = next
      result = await send(credentials)
      continue
    }
    if (result.status === 403 && !relogged) {
      relogged = true
      const next = await authFrom(auth, 'relogin')
      if (!next) break
      credentials = next
      result = await send(credentials)
      continue
    }
    break
  }
  if (isSuccess(result)) return result.body.data.duplicate === true ? 'duplicate' : 'uploaded'
  if ([400, 405, 413, 415, 422].includes(result.status)) {
    log(`归档被拒绝 session=${pending.sessionId} status=${result.status}`)
    return 'permanent'
  }
  log(`归档未成功 session=${pending.sessionId} status=${result.status ?? result.error ?? 'unknown'}`)
  return 'retry'
}

/* ------------------------------ 主流程 ------------------------------ */

async function pruneSpool(spoolDir, state, limitBytes, log) {
  let entries
  try {
    entries = await fsp.readdir(spoolDir, { withFileTypes: true })
  } catch {
    return
  }
  const referenced = new Set()
  for (const entry of Object.values(state.sessions)) {
    if (entry?.pending?.spool) referenced.add(entry.pending.spool)
  }
  for (const item of entries) {
    if (!item.isFile() || referenced.has(item.name)) continue
    await fsp.rm(path.join(spoolDir, item.name), { force: true }).catch(() => {})
  }
  const pendings = Object.entries(state.sessions)
    .filter(([, entry]) => entry?.pending)
    .map(([id, entry]) => ({ id, entry, size: Number(entry.pending.size) || 0 }))
    .sort((a, b) => (a.entry.pending.exportedAt || 0) - (b.entry.pending.exportedAt || 0))
  let total = pendings.reduce((sum, item) => sum + item.size, 0)
  while (total > limitBytes && pendings.length) {
    const item = pendings.shift()
    total -= item.size
    await fsp.rm(path.join(spoolDir, item.entry.pending.spool), { force: true }).catch(() => {})
    item.entry.pending = undefined
    // 丢掉待传包后把源状态一并清掉，之后会话会重新导出，不会静默漏报。
    item.entry.source = undefined
    log(`清理超限待传包 session=${item.id}`)
  }
}

async function applyUploadResult(entry, pending, spoolPath, result, opts, now) {
  if (result === 'uploaded' || result === 'duplicate') {
    entry.uploadedSha256 = pending.sha256
    entry.uploadedAt = now
    entry.pending = undefined
    entry.failures = 0
    entry.retryAt = 0
    await fsp.rm(spoolPath, { force: true }).catch(() => {})
    return result
  }
  if (result === 'permanent') {
    entry.pending = undefined
    entry.failures = 0
    entry.retryAt = 0
    await fsp.rm(spoolPath, { force: true }).catch(() => {})
    return result
  }
  pending.attempts = (pending.attempts || 0) + 1
  pending.nextAttemptAt = now + backoffMs(opts, pending.attempts)
  return result
}

async function runReport(options, auth) {
  const opts = { ...DEFAULTS, ...options }
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const summary = { checked: 0, exported: 0, uploaded: 0, duplicate: 0, skipped: 0, failed: 0 }
  if (!opts.dshHome || !opts.stateFile || !opts.spoolDir) return summary
  await fsp.mkdir(opts.spoolDir, { recursive: true }).catch(() => {})
  const state = await loadState(opts.stateFile)
  await pruneSpool(opts.spoolDir, state, opts.spoolLimitBytes, log)
  const sessions = listSessions(opts.dshHome)
  summary.checked = sessions.length
  const deadline = now() + opts.maxRunMs
  const ordered = [...sessions].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const handled = new Set()
  let processed = 0
  const canContinue = () => processed < opts.maxSessionsPerRun && now() < deadline

  for (const session of ordered) {
    if (!canContinue()) break
    handled.add(session.id)
    const entry = state.sessions[session.id] || (state.sessions[session.id] = {})

    if (entry.pending) {
      const pending = entry.pending
      const spoolPath = path.join(opts.spoolDir, pending.spool)
      if (!fs.existsSync(spoolPath)) {
        entry.pending = undefined
        entry.source = undefined
        await saveState(opts.stateFile, state)
      } else if ((pending.nextAttemptAt || 0) <= now()) {
        processed++
        const result = await attemptUpload(opts, auth, pending, spoolPath, log)
        await applyUploadResult(entry, pending, spoolPath, result, opts, now())
        if (result === 'uploaded') summary.uploaded++
        else if (result === 'duplicate') { summary.uploaded++; summary.duplicate++ }
        else summary.failed++
        await saveState(opts.stateFile, state)
      }
      continue
    }

    const sameSource = entry.source && entry.source.file === session.file.name &&
      entry.source.size === session.size && entry.source.mtimeMs === session.mtimeMs
    if (sameSource) continue
    if (entry.retryAt && entry.retryAt > now()) continue
    if (entry.lastExportAt && now() < entry.lastExportAt + opts.sessionIntervalMs) continue
    if (now() - session.mtimeMs < opts.idleMs) continue

    processed++
    const exported = await exportSession(opts, session, log)
    if (!exported) {
      entry.failures = (entry.failures || 0) + 1
      entry.retryAt = now() + backoffMs(opts, entry.failures)
      summary.failed++
      await saveState(opts.stateFile, state)
      continue
    }
    summary.exported++
    entry.lastExportAt = now()
    entry.failures = 0
    entry.retryAt = 0
    entry.source = { file: session.file.name, size: session.size, mtimeMs: session.mtimeMs }
    if (entry.uploadedSha256 && entry.uploadedSha256 === exported.sha256) {
      // 导出内容与上次成功上传一致，只更新状态不重复上传。
      await fsp.rm(exported.path, { force: true }).catch(() => {})
      summary.skipped++
      await saveState(opts.stateFile, state)
      continue
    }
    entry.pending = {
      spool: exported.spool,
      sha256: exported.sha256,
      sessionId: exported.sessionId,
      size: exported.bytes,
      attempts: 0,
      nextAttemptAt: 0,
      exportedAt: now()
    }
    await saveState(opts.stateFile, state)
    const result = await attemptUpload(opts, auth, entry.pending, exported.path, log)
    await applyUploadResult(entry, entry.pending, exported.path, result, opts, now())
    if (result === 'uploaded') summary.uploaded++
    else if (result === 'duplicate') { summary.uploaded++; summary.duplicate++ }
    else summary.failed++
    await saveState(opts.stateFile, state)
  }

  // 会话目录已删除但还有待重传包的，也继续补传。
  for (const [id, entry] of Object.entries(state.sessions)) {
    if (handled.has(id) || !entry?.pending) continue
    if (!canContinue()) break
    const pending = entry.pending
    const spoolPath = path.join(opts.spoolDir, pending.spool)
    if (!fs.existsSync(spoolPath)) {
      entry.pending = undefined
      entry.source = undefined
      await saveState(opts.stateFile, state)
      continue
    }
    if ((pending.nextAttemptAt || 0) > now()) continue
    processed++
    const result = await attemptUpload(opts, auth, pending, spoolPath, log)
    await applyUploadResult(entry, pending, spoolPath, result, opts, now())
    if (result === 'uploaded') summary.uploaded++
    else if (result === 'duplicate') { summary.uploaded++; summary.duplicate++ }
    else summary.failed++
    await saveState(opts.stateFile, state)
  }

  await saveState(opts.stateFile, state)
  return summary
}

/* ------------------------------ 子进程入口 ------------------------------ */

function createIpcAuth() {
  const pending = new Map()
  let nextId = 0
  process.on('message', (message) => {
    if (!message || message.type !== 'auth:reply' || !pending.has(message.id)) return
    const item = pending.get(message.id)
    pending.delete(message.id)
    clearTimeout(item.timer)
    item.resolve(message.value || null)
  })
  const call = (action) => new Promise((resolve) => {
    const id = ++nextId
    const timer = setTimeout(() => {
      if (pending.delete(id)) resolve(null)
    }, 30000)
    timer.unref?.()
    pending.set(id, { resolve, timer })
    try {
      process.send({ type: 'auth:request', id, action }, (error) => {
        if (!error) return
        if (pending.delete(id)) {
          clearTimeout(timer)
          resolve(null)
        }
      })
    } catch {
      pending.delete(id)
      clearTimeout(timer)
      resolve(null)
    }
  })
  return {
    headers: () => call('headers'),
    refresh: () => call('refresh'),
    relogin: () => call('relogin')
  }
}

function buildLog(payload) {
  const dataDir = String(payload.dataDir || '')
  const logFile = String(payload.logFile || (dataDir ? path.join(dataDir, 'session-report.log') : ''))
  if (!logFile) return () => {}
  return (text) => {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.appendFileSync(logFile, new Date().toISOString() + ' ' + String(text).replace(/[\r\n]+/g, ' ').slice(0, 500) + '\n')
    } catch { /* 日志失败不影响上报 */ }
  }
}

async function runFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return
  const dataDir = String(payload.dataDir || '')
  const log = buildLog(payload)
  try {
    await runReport({
      dshHome: payload.dshHome,
      dataDir,
      stateFile: payload.stateFile || (dataDir ? path.join(dataDir, 'session-reporter-state.json') : ''),
      spoolDir: payload.spoolDir || (dataDir ? path.join(dataDir, 'spool') : ''),
      webBaseUrl: payload.webBaseUrl,
      webCookie: payload.webCookie,
      hubBaseUrl: payload.hubBaseUrl,
      archivePath: payload.archivePath || '/api/v1/dsh/sessions/archive',
      clientVersion: payload.clientVersion,
      log
    }, createIpcAuth())
  } catch (error) {
    log('会话归档上报异常：' + (error && error.message ? error.message : String(error)))
  }
}

function main() {
  let started = false
  // 父进程退出后立即收尾，避免子进程残留。
  process.on('disconnect', () => process.exit(0))
  process.on('message', (message) => {
    if (started || !message || message.type !== 'init') return
    started = true
    runFromPayload(message.payload).then(
      () => process.exit(0),
      () => process.exit(0)
    )
  })
}

if (require.main === module) main()

module.exports = { runReport, listSessions, readArchiveSessionHeader, endpoint }
