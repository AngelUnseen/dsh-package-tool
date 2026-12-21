const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { createServer } = require('node:net')
// Playwright 只把 stderr 中匹配调试端口的行交给 waitForLine，其余 Electron 输出会被丢弃。
// 进程提前退出时它只报 "Process failed to launch!"，打开 pw:browser 才能看到真实原因。
process.env.DEBUG ||= 'pw:browser'
const { _electron: electron } = require('../out/e2e/node_modules/playwright-core')
const { withHub } = require('./dshhub.cjs')

async function waitFor(label, probe, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await probe()
    if (result) return result
    await delay(300)
  }
  throw new Error('Timed out waiting for ' + label)
}

function portFree() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', err => err.code === 'EADDRINUSE' ? resolve(false) : reject(err))
    server.listen(3080, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function verifyLogin({ user, password, url }) {
  assert.ok(await portFree(), 'Port 3080 is occupied before launch')
  const app = await electron.launch({
    executablePath: process.argv[2],
    timeout: 60000,
    args: process.platform === 'linux' ? ['--no-sandbox'] : []
  })
  try {
    const gate = await waitFor('login form', () => app.windows().find(page => /\/login\.html(?:\?|$)/.test(page.url())))
    const sessionUser = () => app.evaluate(async ({ session }, base) => {
      const response = await session.fromPartition('persist:enterprise').fetch(base + '/api/v1/auth/me', {
        credentials: 'include', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(5000)
      })
      if (response.status !== 200) return { status: response.status }
      return { status: 200, userId: (await response.json()).data.userId }
    }, url)
    const state = () => app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows()
      return {
        gate: windows.some(w => w.isVisible() && w.webContents.getURL().startsWith('file:')),
        workspace: windows.some(w => w.isVisible() && w.webContents.getURL().startsWith('http://127.0.0.1:3080/'))
      }
    })
    gate.setDefaultTimeout(20000)
    const logo = gate.locator('img.brand-mark')
    await logo.waitFor({ state: 'visible' })
    await logo.evaluate(image => image.decode())
    // Observe the real login request without reading credentials or changing responses.
    await app.evaluate(({ session }, base) => {
      globalThis.ciLoginStatuses = []
      session.fromPartition('persist:enterprise').webRequest.onCompleted(
        { urls: ['http://127.0.0.1/*'] }, details => {
          if (details.method === 'POST' && details.url === base + '/api/v1/auth/local/login') {
            globalThis.ciLoginStatuses.push(details.statusCode)
          }
        })
    }, url)
    await gate.locator('#username').fill(user)
    await gate.locator('#password').fill('Wrong-password-123!')
    await gate.locator('#submit').click()
    await gate.locator('#bannerText').waitFor({ state: 'visible' })
    const denied = await app.evaluate(() => globalThis.ciLoginStatuses[0])
    assert.ok([400, 401].includes(denied), 'Unexpected local login response: ' + denied)
    assert.deepEqual(await sessionUser(), { status: 401 })
    assert.deepEqual(await state(), { gate: true, workspace: false })
    console.log('Wrong password denied, workspace hidden')

    await gate.locator('#password').fill(password)
    await gate.locator('#submit').click()
    await waitFor('authenticated workspace', async () => {
      const current = await state()
      return current.workspace && !current.gate
    }, 90000)
    assert.deepEqual(await sessionUser(), { status: 200, userId: 'desktop-ci' })
    assert.deepEqual(await app.evaluate(() => globalThis.ciLoginStatuses), [denied, 200])
    const workspace = app.windows().find(page => page.url().startsWith('http://127.0.0.1:3080/'))
    assert.ok(workspace, 'Missing workspace renderer')
    await workspace.waitForFunction(() => document.readyState === 'complete' && document.body.innerText.trim().length > 0,
      undefined, { timeout: 30000 })
    console.log('dshhub session verified, workspace visible and rendered')
  } finally {
    await app.close()
  }
  await waitFor('port 3080 release', portFree, 20000)
}

withHub(verifyLogin).catch(error => {
  console.error(error.message.replace(/filling ["'].*/g, 'filling [redacted]'))
  process.exitCode = 1
})
