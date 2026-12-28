// 应用内更新：检查版本、下载安装包、校验 SHA-256、生成并执行独立更新启动器。
// 只依赖 Node 内置模块，便于脱离 Electron 单测。
const http = require('node:http')
const https = require('node:https')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { spawn } = require('node:child_process')

const CHECK_PATH = '/api/v1/dsh/app/update/check'
const PLATFORM_IDS = { win32: 'win-64', linux: 'fangde' }
const MAX_REDIRECTS = 8
const IDLE_TIMEOUT = 30 * 1000
const SHA256_RE = /^[0-9a-fA-F]{64}$/

function openGet(urlString, redirects = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(urlString)
    } catch (error) {
      reject(error)
      return
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      reject(new Error('不支持的更新地址协议'))
      return
    }
    const request = (parsed.protocol === 'https:' ? https : http).request(parsed, { method: 'GET' })
    request.setTimeout(IDLE_TIMEOUT, () => request.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })))
    request.on('error', reject)
    request.on('response', (response) => {
      const status = response.statusCode || 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        if (redirects <= 0) {
          reject(new Error('重定向次数过多'))
          return
        }
        let next
        try {
          next = new URL(response.headers.location, parsed).href
        } catch (error) {
          reject(error)
          return
        }
        openGet(next, redirects - 1).then(resolve, reject)
        return
      }
      if (status !== 200) {
        response.resume()
        reject(new Error('HTTP ' + status))
        return
      }
      resolve(response)
    })
    request.end()
  })
}

async function checkUpdate({ baseUrl, platform, currentVersion }) {
  const platformId = PLATFORM_IDS[platform] || platform
  if (!platformId) throw new Error('缺少平台标识')
  const url = new URL(CHECK_PATH, String(baseUrl).replace(/\/+$/, '') + '/')
  url.searchParams.set('platformId', platformId)
  url.searchParams.set('currentVersion', String(currentVersion || ''))
  const response = await openGet(url.href)
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  let envelope
  try {
    envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('更新接口返回无效数据')
  }
  if (!envelope || typeof envelope !== 'object' || envelope.code !== 0) {
    throw new Error('更新接口返回错误：' + (envelope?.msg || envelope?.code || '未知错误'))
  }
  const data = envelope.data
  if (!data || typeof data !== 'object' || typeof data.hasUpdate !== 'boolean') {
    throw new Error('更新接口返回格式错误')
  }
  // 无更新时后端仍可能返回当前已上架包信息，或全部为 null；一律以 hasUpdate 为准。
  if (!data.hasUpdate) return null
  const { version, downloadUrl, sha256, fileName, sizeBytes } = data
  if (![version, downloadUrl, sha256, fileName].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('更新接口缺少必要字段')
  }
  if (!/^https?:\/\//i.test(downloadUrl.trim())) throw new Error('更新下载地址无效')
  if (!SHA256_RE.test(sha256.trim())) throw new Error('更新包校验值无效')
  if (path.basename(fileName.trim()) !== fileName.trim() || /[\\/\r\n*?:"<>|]/.test(fileName)) {
    throw new Error('更新包文件名无效')
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error('更新包大小无效')
  return {
    version: version.trim(),
    downloadUrl: downloadUrl.trim(),
    sha256: sha256.trim().toLowerCase(),
    fileName: fileName.trim(),
    sizeBytes
  }
}

async function downloadInstaller({ url, destPath, sha256, sizeBytes, onProgress }) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true })
  const temp = destPath + '.part'
  let response
  try {
    response = await openGet(url)
    const hash = crypto.createHash('sha256')
    let bytes = 0
    const total = Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes : undefined
    const hasher = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk)
        bytes += chunk.length
        if (onProgress) onProgress(bytes, total)
        callback(null, chunk)
      }
    })
    await pipeline(response, hasher, fs.createWriteStream(temp))
    const actual = hash.digest('hex')
    if (total !== undefined && bytes !== total) throw new Error('更新包大小校验失败')
    if (actual !== String(sha256).toLowerCase()) throw new Error('更新包校验失败')
    await fsp.rename(temp, destPath)
    return { path: destPath, bytes, sha256: actual }
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

// 启动器独立于主进程运行：等待应用完全退出后再静默覆盖安装，最后重启新版本。
// 参数用单引号转义，避免安装路径或日志路径中的特殊字符破坏 PowerShell 语法。
function buildLauncherScript({ installerPath, installDir, exePath, pid, logPath }) {
  const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'"
  return [
    "$ErrorActionPreference = 'Stop'",
    `$installer = ${quote(installerPath)}`,
    `$installDir = ${quote(installDir)}`,
    `$exe = ${quote(exePath)}`,
    `$log = ${quote(logPath)}`,
    `$waitPid = ${Number(pid) || 0}`,
    'function Write-Log($msg) { Add-Content -LiteralPath $log -Value ("[" + (Get-Date -Format o) + "] " + $msg) -Encoding UTF8 }',
    'try {',
    '  Write-Log "等待应用退出 (PID=$waitPid)"',
    '  for ($i = 0; $i -lt 60; $i++) {',
    '    $alive = @(Get-Process -Id $waitPid -ErrorAction SilentlyContinue).Count -gt 0',
    '    $exeRunning = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }).Count -gt 0',
    '    if (-not $alive -and -not $exeRunning) { break }',
    '    Start-Sleep -Milliseconds 500',
    '  }',
    '  if (@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }).Count -gt 0) { throw "应用仍在运行，已中止更新" }',
    '  Write-Log "开始静默安装"',
    '  $proc = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDir" -Wait -PassThru',
    '  Write-Log "安装退出码 $($proc.ExitCode)"',
    '  if ($proc.ExitCode -ne 0) { throw "安装失败，退出码 $($proc.ExitCode)" }',
    '  Start-Sleep -Milliseconds 800',
    '  Write-Log "启动新版本"',
    '  Start-Process -FilePath $exe',
    '  Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue',
    '} catch {',
    '  Write-Log ("更新失败: " + $_.Exception.Message)',
    '  exit 1',
    '}'
  ].join('\r\n') + '\r\n'
}

async function writeUpdateLauncher(options) {
  const scriptPath = options.scriptPath || path.join(path.dirname(options.logPath), 'dsh-update-launcher-' + process.pid + '.ps1')
  await fsp.mkdir(path.dirname(scriptPath), { recursive: true })
  await fsp.writeFile(scriptPath, buildLauncherScript(options), 'utf8')
  return scriptPath
}

function launchUpdate({ scriptPath, powershell }) {
  const shell = powershell || path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(shell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath
  ], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return child.pid
}

module.exports = {
  CHECK_PATH,
  PLATFORM_IDS,
  checkUpdate,
  downloadInstaller,
  buildLauncherScript,
  writeUpdateLauncher,
  launchUpdate
}
