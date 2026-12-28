'use strict'

// 模拟生成应用主进程访问本地 dsh web 的流程：启动输出的 token 换取 Cookie，再调会话导出路由。
const DEFAULT_BASE = 'http://127.0.0.1:3080'

function normalizedBase(baseUrl) {
  const url = new URL(baseUrl || DEFAULT_BASE)
  return url.origin
}

async function loginWithToken(baseUrl, token) {
  const res = await fetch(new URL('/?token=' + encodeURIComponent(token), normalizedBase(baseUrl)), {
    redirect: 'manual',
    signal: AbortSignal.timeout(8000)
  })
  await res.body?.cancel()
  if (res.status !== 303 && res.status !== 302 && res.status !== 200) {
    throw new Error('token 登录失败：HTTP ' + res.status)
  }
  const rawCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean)
  const cookie = rawCookies.map(value => value.split(';')[0]).filter(Boolean).join('; ')
  if (!cookie) throw new Error('token 登录未返回 Cookie（HTTP ' + res.status + '）')
  return cookie
}

async function requestExport(baseUrl, sessionId, { cookie, includeDescendants = false, timeoutMs = 60000 } = {}) {
  const url = new URL('/api/session.export', normalizedBase(baseUrl))
  url.searchParams.set('sessionId', sessionId)
  if (includeDescendants) url.searchParams.set('includeDescendants', 'true')
  const headers = cookie ? { cookie } : {}
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  const body = Buffer.from(await res.arrayBuffer())
  return { status: res.status, contentType: res.headers.get('content-type') || '', body }
}

async function requestMarkdown(baseUrl, sessionId, { cookie, timeoutMs = 60000 } = {}) {
  const url = new URL('/api/session.markdown', normalizedBase(baseUrl))
  url.searchParams.set('sessionId', sessionId)
  const headers = cookie ? { cookie } : {}
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  const body = await res.text()
  return { status: res.status, contentType: res.headers.get('content-type') || '', body }
}

module.exports = { DEFAULT_BASE, loginWithToken, requestExport, requestMarkdown }
