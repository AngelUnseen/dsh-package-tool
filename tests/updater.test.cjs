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
    let progress = 0
    let total = 0
    const result = await updater.downloadInstaller({
      url: baseUrl + '/api/v1/client-downloads/12/file',
      destPath,
      sha256: sha,
      sizeBytes: payload.length,
      onProgress: (bytes, size) => { progress = bytes; total = size }
    })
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
  assert.match(script, /Start-Process -FilePath \$installer -ArgumentList "\/S \/D=\$installDir" -Wait -PassThru/)
  assert.match(script, /Start-Process -FilePath \$exe/)
  assert.match(script, /Get-Process -Id \$waitPid/)
  assert.match(script, /if \(\$proc\.ExitCode -ne 0\) \{ throw/)
})
