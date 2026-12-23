'use strict'

// 验证 2：通过本地 dsh web 的会话导出路由（session-log-export 插件自带）获取对话原文。
// 覆盖 token → Cookie 登录、401 拒绝、Markdown 导出、ZIP 导出（含/不含 subagent）。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { parseArgs } = require('./lib/args.cjs')
const { resolveDshHome, listSessions, readHeader } = require('./lib/session-store.cjs')
const { loginWithToken, requestExport, requestMarkdown } = require('./lib/dsh-client.cjs')
const { listEntries, extractEntry } = require('./lib/zip-utils.cjs')

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

async function main() {
  const args = parseArgs()
  const baseUrl = args['base-url'] || 'http://127.0.0.1:3080'
  const token = args.token
  if (!token) throw new Error('需要 --token（取自 dsh web 启动输出 "dsh web: http://...?token=..."）')
  const dshHome = resolveDshHome(args['dsh-home'])
  const outDir = args['out-dir'] ? path.resolve(args['out-dir']) : null
  if (outDir) fs.mkdirSync(outDir, { recursive: true })

  const summary = { baseUrl, dshHome, checks: {} }
  const sessions = listSessions(dshHome)
  let target = null
  let children = []
  if (args.session) {
    target = { id: args.session }
  } else {
    const headers = new Map()
    for (const session of sessions) {
      try { headers.set(session.id, readHeader(session)) } catch { /* 损坏日志不参与挑选 */ }
    }
    const candidates = sessions.filter(s => {
      const h = headers.get(s.id)
      return h && h.origin !== 'subagent' && !h.parentSession
    })
    let best = null
    for (const candidate of candidates) {
      const kids = sessions.filter(s => headers.get(s.id)?.parentSession === candidate.id)
      if (!best || kids.length > best.kids.length) best = { session: candidate, kids }
    }
    target = best?.session
    children = best?.kids.map(s => s.id) || []
    if (target) summary.selected = { id: target.id, children: children.length }
  }
  if (!target) throw new Error('没有可用的会话：' + dshHome + '/sessions')
  const sessionId = target.id

  // 1) 未登录访问受保护路由应 401
  const unauth = await requestMarkdown(baseUrl, sessionId)
  summary.checks.unauthStatus = unauth.status
  if (unauth.status !== 401) throw new Error('预期未登录 401，实际 ' + unauth.status)

  // 2) 启动 token 换 Cookie
  const cookie = await loginWithToken(baseUrl, token)
  summary.checks.cookieObtained = true
  summary.checks.cookieLength = cookie.length

  // 3) Markdown 导出
  const markdown = await requestMarkdown(baseUrl, sessionId, { cookie })
  summary.checks.markdownStatus = markdown.status
  if (markdown.status !== 200) throw new Error('markdown 导出失败：HTTP ' + markdown.status + ' ' + markdown.body.slice(0, 200))
  summary.checks.markdownContentType = markdown.contentType
  summary.checks.markdownBytes = Buffer.byteLength(markdown.body, 'utf8')
  summary.checks.markdownFirstLineIsTitle = markdown.body.startsWith('# ')
  summary.checks.markdownSha256 = sha256(Buffer.from(markdown.body, 'utf8'))
  if (outDir) fs.writeFileSync(path.join(outDir, 'session-' + sessionId + '.md'), markdown.body)

  // 4) ZIP 导出（不含子会话）
  const zipSelf = await requestExport(baseUrl, sessionId, { cookie })
  summary.checks.zipStatus = zipSelf.status
  if (zipSelf.status !== 200) throw new Error('ZIP 导出失败：HTTP ' + zipSelf.status)
  summary.checks.zipContentType = zipSelf.contentType
  summary.checks.zipBytes = zipSelf.body.length
  summary.checks.zipSha256 = sha256(zipSelf.body)
  const selfEntries = listEntries(zipSelf.body)
  summary.checks.zipEntries = selfEntries.map(e => ({ name: e.name, uncompressedSize: e.uncompressedSize }))
  const selfLog = selfEntries.find(e => !e.name.includes('/') && /^session(\.v\d+)?\.jsonl$/.test(e.name))
  if (!selfLog) throw new Error('ZIP 中找不到根会话日志')
  const selfJsonl = extractEntry(zipSelf.body, selfLog).toString('utf8')
  const selfLines = selfJsonl.split('\n').filter(Boolean)
  const selfHeader = JSON.parse(selfLines[0])
  if (selfHeader.type !== 'session' || selfHeader.id !== sessionId) {
    throw new Error('ZIP 日志 header 与会话 id 不一致：' + selfHeader.id + ' vs ' + sessionId)
  }
  const eventTypes = {}
  for (const line of selfLines.slice(1)) {
    const event = JSON.parse(line)
    eventTypes[event.type] = (eventTypes[event.type] || 0) + 1
  }
  summary.checks.zipJsonlLines = selfLines.length
  summary.checks.zipJsonlBytes = Buffer.byteLength(selfJsonl, 'utf8')
  summary.checks.zipHasSubagentEntries = selfEntries.some(e => e.name.startsWith('subagents/'))
  summary.checks.eventTypes = eventTypes
  if (outDir) fs.writeFileSync(path.join(outDir, 'session-' + sessionId + '.zip'), zipSelf.body)

  // 5) includeDescendants=true 时包含子会话（如有）
  if (!children.length && !args.session) {
    // 样本没有子会话时跳过该断言
  } else {
    const zipTree = await requestExport(baseUrl, sessionId, { cookie, includeDescendants: true })
    const treeEntries = listEntries(zipTree.body)
    const subagentEntries = treeEntries.filter(e => e.name.startsWith('subagents/'))
    summary.checks.withDescendants = {
      status: zipTree.status,
      bytes: zipTree.body.length,
      entries: treeEntries.map(e => e.name),
      subagentEntries: subagentEntries.length
    }
    if (outDir) fs.writeFileSync(path.join(outDir, 'session-' + sessionId + '-tree.zip'), zipTree.body)
  }

  // 6) 错误路由语义
  const missing = await requestMarkdown(baseUrl, '', { cookie }).catch(() => ({ status: 'skip' }))
  const unknown = await requestMarkdown(baseUrl, '00000000-0000-0000-0000-000000000000', { cookie })
  summary.checks.missingSessionIdStatus = missing.status
  summary.checks.unknownSessionStatus = unknown.status

  summary.ok = true
  console.log(JSON.stringify(summary, null, 2))
  if (outDir) fs.writeFileSync(path.join(outDir, 'http-export.json'), JSON.stringify(summary, null, 2) + '\n')
}

main().catch(error => { console.error(error.message || error); process.exitCode = 1 })
