const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const updater = require('../templates/app/updater.cjs')

async function withServer(handler, run) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    return await run(baseUrl)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

function envelope(data, code = 0, msg = 'success') {
  return { code, msg, data, timestamp: '2026-12-28T17:21:59Z', requestId: 'test' }
}

function validData(baseUrl, payload = 'installer-bytes') {
  return {
    hasUpdate: true,
    version: '1.2.4',
    downloadUrl: `${baseUrl}/api/v1/client-downloads/12/file`,
    sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    fileName: 'dsh-client-1.2.4-win-x64.exe',
    sizeBytes: Buffer.byteLength(payload)
  }
}

test('方德拒绝 EXE 和跨源跳转的更新清单', async () => {
  await withServer((req, res) => {
    if (req.url.includes('1.2.2')) {
      res.writeHead(302, { location: 'http://localhost:1/check' })
      return res.end()
    }
    res.end(JSON.stringify(envelope(validData('http://127.0.0.1'))))
  }, async baseUrl => {
    const check = currentVersion => updater.checkUpdate({ baseUrl, platform: 'linux', currentVersion })
    await assert.rejects(check('1.2.2'), /跨源/)
    await assert.rejects(check('1.2.3'), /DEB/)
  })
})

test('检查更新只发送 platformId 与 currentVersion，解析 ApiResponse 信封', async () => {
  let received
  await withServer((req, res) => {
    received = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(envelope({ hasUpdate: false, version: '1.2.3' })))
  }, async (baseUrl) => {
    const result = await updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3' })
    assert.equal(result, null)
  })
  assert.equal(received.pathname, updater.CHECK_PATH)
  assert.deepEqual([...received.searchParams.keys()].sort(), ['currentVersion', 'platformId'])
  assert.equal(received.searchParams.get('platformId'), 'win-64')
  assert.equal(received.searchParams.get('currentVersion'), '1.2.3')
})

test('方德平台映射为 fangde，有更新时返回完整字段', async () => {
  let received
  await withServer((req, res) => {
    received = new URL(req.url, 'http://127.0.0.1')
    res.end(JSON.stringify(envelope({
      hasUpdate: true,
      version: '1.2.4',
      downloadUrl: 'http://127.0.0.1/api/v1/client-downloads/13/file',
      sha256: 'A'.repeat(64),
      fileName: 'dsh-client-1.2.4-fangde.deb',
      sizeBytes: 184549376
    })))
  }, async (baseUrl) => {
    const result = await updater.checkUpdate({ baseUrl, platform: 'linux', currentVersion: '1.2.3' })
    assert.equal(received.searchParams.get('platformId'), 'fangde')
    assert.equal(result.version, '1.2.4')
    assert.equal(result.sha256, 'a'.repeat(64))
    assert.equal(result.sizeBytes, 184549376)
  })
})

test('无已上架包时字段全为 null，仍以 hasUpdate 为准', async () => {
  await withServer((_req, res) => {
    res.end(JSON.stringify(envelope({
      hasUpdate: false, version: null, downloadUrl: null, sha256: null, fileName: null, sizeBytes: null
    })))
  }, async (baseUrl) => {
    assert.equal(await updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3' }), null)
  })
})

test('后端信封 code 非 0 时抛出带 msg 的错误', async () => {
  await withServer((_req, res) => {
    res.end(JSON.stringify(envelope(null, 500, '服务异常')))
  }, async (baseUrl) => {
    await assert.rejects(
      () => updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3' }),
      /服务异常/
    )
  })
})

test('拒绝缺字段、非法校验值、非法大小与路径穿越的更新响应', async () => {
  const base = { hasUpdate: true, version: '1.2.4', downloadUrl: 'http://x/file', sha256: 'a'.repeat(64), fileName: 'a.exe', sizeBytes: 100 }
  const cases = [
    { ...base, sizeBytes: undefined },
    { ...base, sizeBytes: 0 },
    { ...base, sizeBytes: 1.5 },
    { ...base, sha256: 'bad' },
    { ...base, fileName: '../a.exe' },
    { ...base, downloadUrl: 'ftp://x/file' }
  ]
  for (const data of cases) {
    await withServer((_req, res) => res.end(JSON.stringify(envelope(data))), async (baseUrl) => {
      await assert.rejects(() => updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3' }))
    })
  }
})

test('检查更新的总超时与 AbortSignal 会中止挂起的请求', async () => {
  await withServer((_req, _res) => { /* 故意不响应 */ }, async baseUrl => {
    const start = Date.now()
    await assert.rejects(
      () => updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3', timeout: 80 }),
      /超时|abort|中止/i
    )
    assert.ok(Date.now() - start < 2000, '应按总超时快速中止')
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 40)
    await assert.rejects(
      () => updater.checkUpdate({ baseUrl, platform: 'win32', currentVersion: '1.2.3', signal: controller.signal }),
      /abort|中止/i
    )
  })
})

test('下载跟随 302 重定向，按 sizeBytes 回报进度并校验 SHA-256', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'updater-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const payload = Buffer.from('offline-installer-bytes')
  const sha = crypto.createHash('sha256').update(payload).digest('hex')
  await withServer((req, res) => {
    if (req.url === '/api/v1/client-downloads/12/file') {
      res.writeHead(302, { Location: '/object-store/signed-file' })
      res.end()
      return
    }
    res.end(payload)
  }, async (baseUrl) => {
    const destPath = path.join(dir, 'dsh-update', 'dsh-client-1.2.4-win-x64.exe')
    let verified = false
    let progress = 0
    let total = 0
    const result = await updater.downloadInstaller({
      url: baseUrl + '/api/v1/client-downloads/12/file',
      destPath,
      sha256: sha,
      sizeBytes: payload.length,
      onVerify: () => { assert.equal(progress, payload.length); verified = true },
      onProgress: (bytes, size) => { progress = bytes; total = size }
    })
    assert.equal(verified, true)
    assert.equal(result.bytes, payload.length)
    assert.equal(result.sha256, sha)
    assert.equal(progress, payload.length)
    assert.equal(total, payload.length)
    assert.deepEqual(await fs.readFile(destPath), payload)
  })
})

test('校验不通过时删除临时文件且不生成目标安装包', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'updater-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await withServer((_req, res) => res.end('broken'), async (baseUrl) => {
    const destPath = path.join(dir, 'broken.exe')
    await assert.rejects(() => updater.downloadInstaller({
      url: baseUrl + '/download',
      destPath,
      sha256: '0'.repeat(64),
      sizeBytes: 6
    }), /校验失败/)
    await assert.rejects(() => fs.access(destPath + '.part'))
    await assert.rejects(() => fs.access(destPath))
  })
})

test('更新启动器等待应用退出后静默覆盖安装并重启', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'updater-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const scriptPath = await updater.writeUpdateLauncher({
    installerPath: path.join(dir, 'new.exe'),
    installDir: 'C:\\Users\\Test\\AppData\\Local\\Programs\\DeepSeek Harness',
    exePath: 'C:\\Users\\Test\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
    pid: 1234,
    logPath: path.join(dir, 'dsh-update.log'),
    scriptPath: path.join(dir, 'launcher.ps1')
  })
  const script = await fs.readFile(scriptPath, 'utf8')
  assert.equal(script.charCodeAt(0), 0xfeff)
  assert.match(script, /::FreeConsole\(\)/)
  assert.ok(script.indexOf('::GetConsoleWindow()') < script.indexOf('WriteAllText($ready'))
  assert.match(script, /Start-Process -FilePath \$exe -WorkingDirectory \$installDir -PassThru/)
  assert.ok(script.indexOf('$window.Show()') < script.indexOf('WriteAllText($ready'))
  assert.match(script, /while \(!\$proc.HasExited\)/)
  assert.match(script, /Start-Process -FilePath \$installer -ArgumentList "\/S \/D=\$installDir" -PassThru/)
  assert.match(script, /Start-Process -FilePath \$exe/)
  assert.match(script, /Get-Process -Id \$waitPid/)
  assert.match(script, /if \(\$proc\.ExitCode -ne 0\) \{ throw/)
})

// 这两项会实际启动 WScript 和 PowerShell，桌面或受限环境下可能弹出系统对话框。
const skipWindowsHost = process.platform !== 'win32' || process.env.DSH_TEST_WINDOWS_HOST !== '1'
test('Windows 启动器在父进程退出后继续执行，路径允许空格与中文', { skip: skipWindowsHost }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '更新 & test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const scriptPath = path.join(dir, '模拟更新.ps1')
  const result = path.join(dir, 'result')
  await fs.writeFile(scriptPath, `
    $parent = Get-Process -Id (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    if ($parent.ProcessName -ne 'wscript') { exit 2 }
    [IO.File]::WriteAllText("$PSCommandPath.ready", 'ready')
    for ($i = 0; $i -lt 100; $i++) {
      if ((Test-Path -LiteralPath "$PSCommandPath.go") -and !(Get-Process -Id $env:TEST_PARENT_PID -ErrorAction SilentlyContinue)) {
        [IO.File]::WriteAllText("$PSScriptRoot/result", 'done')
        exit 0
      }
      Start-Sleep -Milliseconds 100
    }
    exit 1
  `)
  const { execFileSync } = require('node:child_process')
  execFileSync(process.execPath, ['-e', `
    process.env.TEST_PARENT_PID = String(process.pid)
    require(process.argv[1]).launchUpdate({ scriptPath: process.argv[2] })
      .catch(error => { console.error(error); process.exitCode = 1 })
  `, require.resolve('../templates/app/updater.cjs'), scriptPath], { timeout: 20000, windowsHide: true })
  for (let i = 0; i < 60; i++) {
    if (await fs.readFile(result, 'utf8').catch(() => '') === 'done') return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('父进程退出后更新程序没有继续执行')
})

test('Windows 启动失败或确认超时不得交接安装', { skip: skipWindowsHost }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'update-error-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const scriptPath = path.join(dir, 'failed.ps1')
  await fs.writeFile(scriptPath, 'exit 0')
  await assert.rejects(updater.launchUpdate({ scriptPath }), /提前退出/)
  const slow = path.join(dir, 'slow.ps1')
  await fs.writeFile(slow, 'Start-Sleep -Milliseconds 500')
  await assert.rejects(updater.launchUpdate({ scriptPath: slow, timeout: 50 }), /超时/)
  await assert.rejects(fs.access(slow + '.go'))
})
