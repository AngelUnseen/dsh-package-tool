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

function openGet(urlString, redirects = MAX_REDIRECTS, checkOrigin, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('请求已中止'))
      return
    }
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
    const request = (parsed.protocol === 'https:' ? https : http).request(parsed, { method: 'GET', signal })
    const onAbort = () => request.destroy(signal.reason || new Error('请求已中止'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const release = () => signal?.removeEventListener('abort', onAbort)
    request.setTimeout(IDLE_TIMEOUT, () => request.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })))
    request.on('error', error => { release(); reject(error) })
    request.on('response', (response) => {
      const status = response.statusCode || 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        release()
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
        if (checkOrigin && new URL(next).origin !== checkOrigin) {
          reject(new Error('方德更新检查不允许跨源跳转'))
          return
        }
        openGet(next, redirects - 1, checkOrigin, signal).then(resolve, reject)
        return
      }
      if (status !== 200) {
        response.resume()
        release()
        reject(new Error('HTTP ' + status))
        return
      }
      // 响应体读取期间被中止时同步中断，避免慢响应拖住连接。
      if (signal) {
        const abortBody = () => response.destroy(signal.reason || new Error('请求已中止'))
        const done = () => signal.removeEventListener('abort', abortBody)
        signal.addEventListener('abort', abortBody, { once: true })
        response.once('end', done)
        response.once('close', done)
      }
      release()
      resolve(response)
    })
    request.end()
  })
}

// signal/timeout 仅用于版本检查：默认 15 秒总超时并中止请求，不影响安装包下载。
async function checkUpdate({ baseUrl, platform, currentVersion, signal, timeout }) {
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason || new Error('请求已中止'))
  if (signal) {
    if (signal.aborted) throw signal.reason || new Error('请求已中止')
    signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = Number.isFinite(timeout) && timeout > 0
    ? setTimeout(() => controller.abort(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })), timeout)
    : null
  try {
    const platformId = PLATFORM_IDS[platform] || platform
    if (!platformId) throw new Error('缺少平台标识')
    const url = new URL(CHECK_PATH, String(baseUrl).replace(/\/+$/, '') + '/')
    url.searchParams.set('platformId', platformId)
    url.searchParams.set('currentVersion', String(currentVersion || ''))
    const response = await openGet(url.href, MAX_REDIRECTS, platformId === 'fangde' ? url.origin : undefined, controller.signal)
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
    if (platformId === 'fangde' && !/\.deb$/i.test(fileName.trim())) throw new Error('方德更新需要 DEB 安装包')
    return {
      version: version.trim(),
      downloadUrl: downloadUrl.trim(),
      sha256: sha256.trim().toLowerCase(),
      fileName: fileName.trim(),
      sizeBytes
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

async function downloadInstaller({ url, destPath, sha256, sizeBytes, onProgress, onVerify }) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true })
  const temp = destPath + '.part'
  let response
  try {
    response = await openGet(url)
    let bytes = 0
    const total = Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes : undefined
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (onProgress) onProgress(bytes, total)
        callback(null, chunk)
      }
    })
    await pipeline(response, progress, fs.createWriteStream(temp))
    if (onVerify) await onVerify()
    if (total !== undefined && bytes !== total) throw new Error('更新包大小校验失败')
    // 校验落盘文件，确保安装程序读取的内容与服务端摘要一致。
    const hash = crypto.createHash('sha256')
    for await (const chunk of fs.createReadStream(temp)) hash.update(chunk)
    const actual = hash.digest('hex')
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
function buildLauncherScript({ installerPath, installDir, exePath, pid, logPath, dark = false }) {
  const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'"
  const template = fs.readFileSync(path.join(__dirname, 'update-launcher.ps1'), 'utf8')
  return [
    "$ErrorActionPreference = 'Stop'",
    `$installer = ${quote(installerPath)}`,
    `$installDir = ${quote(installDir)}`,
    `$exe = ${quote(exePath)}`,
    `$log = ${quote(logPath)}`,
    `$waitPid = ${Number(pid) || 0}`,
    dark ? '$dark = $true' : '$dark = $false',
    template
  ].join('\r\n')
}

async function writeUpdateLauncher(options) {
  const scriptPath = options.scriptPath || path.join(path.dirname(options.logPath), 'dsh-update-launcher-' + crypto.randomUUID() + '.ps1')
  await fsp.mkdir(path.dirname(scriptPath), { recursive: true })
  // Windows PowerShell 5.1 通过 BOM 识别 UTF-8，避免中文路径和提示乱码。
  await fsp.writeFile(scriptPath, '\uFEFF' + buildLauncherScript(options), { flag: 'wx' })
  return scriptPath
}

function launchUpdate({ scriptPath, powershell, timeout = 15000, canQuit = () => true }) {
  const shell = powershell || path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    // 无控制台的 Windows Script Host 负责独立托管 PowerShell。直接 detached
    // 启动控制台程序在部分 Windows 环境下会在脚本执行前退出。
    const host = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe')
    const bridge = scriptPath + '.js'
    // 仅传入同目录文件名，避免临时目录中的 %变量% 被 WSH 展开。
    fs.writeFileSync(bridge, [
      'var sh = new ActiveXObject("WScript.Shell");',
      'var args = WScript.Arguments;',
      `var command = '"' + args(0) + '" -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "' + args(1) + '"';`,
      'WScript.Quit(sh.Run(command, 0, true));'
    ].join('\r\n'), { flag: 'wx' })
    const child = spawn(host, ['//B', '//NoLogo', bridge, shell, path.basename(scriptPath)], {
      detached: true, windowsHide: true, stdio: 'ignore', cwd: path.dirname(scriptPath)
    })
    let finished = false
    function finish(error) {
      if (finished) return
      finished = true
      clearInterval(poll)
      clearTimeout(deadline)
      child.unref()
      fsp.rm(bridge, { force: true }).catch(() => {})
      if (error) {
        child.kill()
        for (const suffix of ['', '.ready', '.error', '.go']) {
          fsp.rm(scriptPath + suffix, { force: true }).catch(() => {})
        }
        reject(error)
      } else resolve(child.pid)
    }
    const deadline = setTimeout(() => finish(new Error('更新窗口启动超时，请检查 Windows Script Host 和 PowerShell 是否可用。')), timeout)
    const poll = setInterval(() => {
      try {
        if (!fs.existsSync(scriptPath + '.ready')) return
        if (!canQuit()) throw new Error('更新已取消。')
        fs.writeFileSync(scriptPath + '.go', 'go', { flag: 'wx' })
        finish()
      } catch (error) { finish(error) }
    }, 100)
    child.once('error', finish)
    child.once('exit', code => {
      if (finished) return
      let reason
      try { reason = fs.readFileSync(scriptPath + '.error', 'utf8') } catch {}
      finish(new Error(reason || '更新程序提前退出（退出码 ' + code + '），请检查 Windows Script Host 和 PowerShell 是否可用。'))
    })
  })
}

// 仅在管理员完成复核后交接。父进程提前退出会关闭 stdin，启动器随之中止。
function launchDebUpdate({ installerPath, info, canQuit, script = fs.readFileSync(path.join(__dirname, 'update-launcher.sh'), 'utf8') }) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', ['-c', script, 'dsh-update', installerPath,
      String(info.sizeBytes), info.sha256, info.version, String(process.pid)], {
      detached: true, cwd: '/', stdio: ['pipe', 'pipe', 'ignore']
    })
    const timer = setTimeout(() => finish(new Error('授权或更新包复核超时')), 300000)
    let finished = false
    function finish(error) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.stdout.destroy()
      child.unref()
      if (error) reject(error)
      else resolve()
    }
    child.once('error', finish)
    child.stdin.once('error', finish)
    child.stdout.once('error', finish)
    child.once('close', () => finish(new Error('更新程序提前退出')))
    let line = ''
    child.stdout.setEncoding('utf8').on('data', chunk => {
      line += chunk
      if (!line.includes('\n') || finished) return
      if (line.trim() === 'CANCEL') return finish(Object.assign(new Error('已取消授权'), { cancelled: true }))
      if (line.trim() !== 'READY') return finish(new Error(line.trim().replace(/^ERROR /, '')))
      if (!canQuit()) return finish(new Error('应用正在退出'))
      child.stdin.end('GO\n', finish)
    })
  })
}

module.exports = {
  launchDebUpdate,
  CHECK_PATH,
  PLATFORM_IDS,
  checkUpdate,
  downloadInstaller,
  buildLauncherScript,
  writeUpdateLauncher,
  launchUpdate
}
