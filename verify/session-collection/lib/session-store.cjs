'use strict'

// 读取 DSH_HOME/sessions 下的 JSONL 会话日志（只读，不修改任何会话文件）。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { decodeFirstFrame, decodeAll } = require('./zstd-frames.cjs')

function resolveDshHome(flag) {
  if (flag) return path.resolve(flag)
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
    return path.resolve(process.env.DSH_HOME.trim().replace(/^~(?=$|[\\/])/, os.homedir()))
  }
  return path.join(os.homedir(), '.dsh')
}

function parseSessionFilename(name) {
  const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name)
  if (!match) return null
  return { version: match[1] ? Number(match[1]) : 0, compressed: Boolean(match[2]) }
}

function pickSessionFile(dir) {
  let best = null
  for (const name of fs.readdirSync(dir)) {
    const parsed = parseSessionFilename(name)
    if (!parsed) continue
    if (!best || parsed.version > best.version ||
        (parsed.version === best.version && parsed.compressed && !best.compressed)) {
      best = { ...parsed, name, file: path.join(dir, name) }
    }
  }
  return best
}

// 会话目录名即会话 id（DSH 对 id 做单射路径转义；uuid / session-uuid 形式与 id 相同）。
function listSessions(dshHome) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return []
  const sessions = []
  for (const workspace of fs.readdirSync(root)) {
    const workspaceDir = path.join(root, workspace)
    if (!fs.statSync(workspaceDir).isDirectory()) continue
    for (const dirName of fs.readdirSync(workspaceDir)) {
      const dir = path.join(workspaceDir, dirName)
      if (!fs.statSync(dir).isDirectory()) continue
      const current = pickSessionFile(dir)
      if (!current) continue
      const stat = fs.statSync(current.file)
      sessions.push({
        id: dirName,
        workspace,
        dir,
        file: current.file,
        fileVersion: current.version,
        compressed: current.compressed,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs
      })
    }
  }
  return sessions
}

function readEvents(session) {
  const buf = fs.readFileSync(session.file)
  const text = session.compressed ? decodeAll(buf).toString('utf8') : buf.toString('utf8')
  const lines = text.split('\n').filter(Boolean)
  return lines.map(line => JSON.parse(line))
}

function readHeader(session) {
  const buf = fs.readFileSync(session.file)
  let text
  if (session.compressed) {
    text = decodeFirstFrame(buf).toString('utf8')
  } else {
    // 原始 JSONL 只需首行；整文件读取在此仅用于验证脚本，量级可控。
    text = buf.toString('utf8')
  }
  const first = JSON.parse(text.split('\n')[0])
  if (first.type !== 'session') throw new Error('unexpected first record type: ' + first.type)
  return first
}

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

module.exports = {
  resolveDshHome,
  parseSessionFilename,
  pickSessionFile,
  listSessions,
  readHeader,
  readEvents,
  textOfBlocks
}
