'use strict'

// 验证 1：不依赖 dsh web，直接从 DSH_HOME/sessions 解析会话日志并提取对话原文。
// 只输出统计与结构信息，不打印会话内容。
const fs = require('node:fs')
const path = require('node:path')
const { parseArgs } = require('./lib/args.cjs')
const { resolveDshHome, listSessions, readHeader, readEvents, textOfBlocks } = require('./lib/session-store.cjs')

async function main() {
  const args = parseArgs()
  const dshHome = resolveDshHome(args['dsh-home'])
  const sessions = listSessions(dshHome)
  const started = Date.now()
  const report = {
    dshHome,
    sessions: sessions.length,
    roots: 0,
    subagents: 0,
    decoded: 0,
    failures: [],
    formatVersions: {},
    fileVersions: {},
    eventTypes: {},
    userMessages: 0,
    assistantMessages: 0,
    userTextChars: 0,
    assistantTextChars: 0,
    toolCalls: 0,
    perSession: []
  }
  for (const session of sessions) {
    try {
      const header = readHeader(session)
      const events = readEvents(session)
      report.decoded++
      const isSubagent = header.origin === 'subagent' || Boolean(header.parentSession)
      if (isSubagent) report.subagents++
      else report.roots++
      const formatKey = 'v' + header.version
      report.formatVersions[formatKey] = (report.formatVersions[formatKey] || 0) + 1
      const fileKey = 'v' + session.fileVersion + (session.compressed ? '.zstd' : '.jsonl')
      report.fileVersions[fileKey] = (report.fileVersions[fileKey] || 0) + 1
      let userMessages = 0, assistantMessages = 0, userChars = 0, assistantChars = 0, toolCalls = 0
      for (const event of events.slice(1)) {
        report.eventTypes[event.type] = (report.eventTypes[event.type] || 0) + 1
        if (event.type === 'user/message') {
          userMessages++
          userChars += textOfBlocks(event.data?.content).length
        } else if (event.type === 'assistant/message') {
          assistantMessages++
          assistantChars += textOfBlocks(event.data?.message?.content).length
        } else if (event.type === 'tool/call') {
          toolCalls++
        }
      }
      report.userMessages += userMessages
      report.assistantMessages += assistantMessages
      report.userTextChars += userChars
      report.assistantTextChars += assistantChars
      report.toolCalls += toolCalls
      report.perSession.push({
        id: session.id,
        workspace: session.workspace,
        origin: isSubagent ? 'subagent' : 'root',
        parentSession: header.parentSession || null,
        format: formatKey,
        bytes: session.bytes,
        events: events.length,
        userMessages,
        assistantMessages,
        toolCalls
      })
    } catch (error) {
      report.failures.push({ id: session.id, file: session.file, error: error.message })
    }
  }
  report.elapsedMs = Date.now() - started

  const summary = {
    dshHome: report.dshHome,
    sessions: report.sessions,
    roots: report.roots,
    subagents: report.subagents,
    decoded: report.decoded,
    failures: report.failures.length,
    formatVersions: report.formatVersions,
    fileVersions: report.fileVersions,
    userMessages: report.userMessages,
    assistantMessages: report.assistantMessages,
    toolCalls: report.toolCalls,
    userTextChars: report.userTextChars,
    assistantTextChars: report.assistantTextChars,
    topEventTypes: Object.entries(report.eventTypes).sort((a, b) => b[1] - a[1]).slice(0, 12),
    elapsedMs: report.elapsedMs
  }
  console.log(JSON.stringify(summary, null, 2))
  if (report.failures.length) console.error('failures:', JSON.stringify(report.failures, null, 2))
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n')
    console.log('已写入：' + path.resolve(args.out))
  }
  process.exitCode = report.failures.length ? 1 : 0
}

main().catch(error => { console.error(error); process.exitCode = 1 })
