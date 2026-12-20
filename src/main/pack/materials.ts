import type { PackConfig } from '../../shared/types'
import { spawn } from 'node:child_process'
import { existsSync, createWriteStream } from 'node:fs'
import { mkdir, writeFile, appendFile, symlink, unlink } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  DSH_PACKAGE,
  DSH_REGISTRY,
  NODE_MIRROR
} from '../../shared/constants'

export type LogFn = (message: string) => void

function npmCommand(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

/** Windows 自带的 bsdtar 同时支持 zip / tar.xz；Git Bash 的 GNU tar 不支持 xz，优先用系统 tar */
function tarCommand(): string {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(systemTar)) return systemTar
  }
  return 'tar'
}

function run(cmd: string, args: string[], cwd: string, log?: LogFn): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: cmd === 'npm.cmd',
      windowsHide: true
    })
    let stderr = ''
    child.stdout?.on('data', (chunk) => log?.(chunk.toString().trim()))
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString()
      stderr += text
      log?.(text.trim())
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} 退出码 ${code}：${stderr.slice(-600)}`))
    })
  })
}

export type Progress = (received: number, total?: number) => void

async function downloadFile(url: string, dest: string, progress: Progress, checksum?: string) {
  const response = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } })
  if (!response.ok || !response.body) throw new Error('下载失败 ' + url + ' HTTP ' + response.status)
  const total = response.headers.has('content-encoding') ? undefined : Number(response.headers.get('content-length')) || undefined
  const hash = createHash('sha256')
  let received = 0
  let last = Date.now()
  progress(0, total)
  await mkdir(dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(response.body as never), async function* (stream) {
    for await (const chunk of stream) {
      received += chunk.length
      if (checksum) hash.update(chunk)
      if (Date.now() - last >= 120) {
        progress(received, total)
        last = Date.now()
      }
      yield chunk
    }
  }, createWriteStream(dest))
  if (total && received !== total) throw new Error('下载不完整 ' + url)
  if (checksum && hash.digest('hex') !== checksum) throw new Error('Python 下载校验失败')
  progress(received, received)
}

/** 检查 npm registry 上是否存在指定版本的 DSH 包 */
export async function checkDshVersion(version: string): Promise<void> {
  const url = `${DSH_REGISTRY}/${DSH_PACKAGE.replace('/', '%2F')}/${version}`
  const response = await fetch(url, { method: 'HEAD' })
  if (!response.ok) throw new Error(`registry 上找不到 ${DSH_PACKAGE}@${version}（HTTP ${response.status}）`)
}

/** 检查 npmmirror 上是否存在目标平台的 Node 运行时 */
export async function checkNodeVersion(version: string, platform: NodeJS.Platform): Promise<void> {
  const file = platform === 'win32'
    ? `node-v${version}-win-x64.zip`
    : `node-v${version}-linux-x64.tar.xz`
  const response = await fetch(`${NODE_MIRROR}v${version}/${file}`, { method: 'HEAD' })
  if (!response.ok) throw new Error(`镜像上找不到 ${file}（HTTP ${response.status}）`)
}

/** 下载并解压随包 Node 运行时到 primary-runtime/dependencies/node */
export async function fetchNodeRuntime(
  version: string,
  platform: NodeJS.Platform,
  stagingDir: string,
  progress: Progress,
  log?: LogFn
): Promise<string> {
  const file = platform === 'win32'
    ? `node-v${version}-win-x64.zip`
    : `node-v${version}-linux-x64.tar.xz`
  const archive = join(stagingDir, '_download', file)
  const node = join(stagingDir, 'resources', 'primary-runtime', 'dependencies', 'node')
  const runtimeDir = platform === 'win32' ? join(node, 'bin') : node
  await mkdir(join(node, 'node_modules'), { recursive: true })
  await mkdir(runtimeDir, { recursive: true })
  log?.(`下载 ${file}`)
  await downloadFile(`${NODE_MIRROR}v${version}/${file}`, archive, progress)
  log?.('解压 Node 运行时')
  await run(tarCommand(), ['-xf', archive, '-C', runtimeDir, '--strip-components=1'], stagingDir)
  const actual = platform === 'win32' ? join(runtimeDir, 'node.exe') : join(runtimeDir, 'bin', 'node')
  if (!existsSync(actual)) throw new Error(`Node 运行时解压结果缺失：${actual}`)
  return runtimeDir
}

/** 把物料打成单个压缩包：避免 electron-builder 逐文件复制大量 EXE 时被 Windows 实时防护锁定 */
export async function archiveResources(stagingDir: string, log?: LogFn): Promise<string> {
  const isWindows = process.platform === 'win32'
  const archiveName = isWindows ? 'resources.zip' : 'resources.tar.gz'
  const archive = join(stagingDir, archiveName)
  const source = join(stagingDir, 'resources')
  const args = isWindows
    ? ['-a', '-cf', archive, '-C', source, '.']
    : ['-czf', archive, '-C', source, '.']
  log?.(`打包离线物料：${archiveName}`)
  await run(tarCommand(), args, stagingDir)
  return archive
}

export async function fetchDsh(version: string, staging: string, progress: Progress) {
  const url = DSH_REGISTRY + '/' + DSH_PACKAGE + '/-/dsh-' + version + '.tgz'
  await downloadFile(url, join(staging, '_download', 'dsh.tgz'), progress)
}

export async function installDsh(staging: string, log: LogFn) {
  const dir = join(staging, 'resources')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-offline-dependencies', private: true,
    dependencies: { [DSH_PACKAGE]: 'file:../_download/dsh.tgz' }
  }))
  await run(npmCommand(), ['install', '--registry=' + DSH_REGISTRY, '--ignore-scripts',
    '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error'], dir, log)
  if (!existsSync(join(dir, 'node_modules', DSH_PACKAGE, 'lib', 'bin.js'))) throw new Error('DSH CLI 缺失')
}

function pnpmUrl(version: string) {
  return DSH_REGISTRY + '/pnpm/-/pnpm-' + version + '.tgz'
}

async function checkArchive(name: string, url: string) {
  const response = await fetch(url, { method: 'HEAD' })
  if (!response.ok) throw new Error(name + ' 发行包不可用（HTTP ' + response.status + '）')
}

export async function checkPnpmVersion(version: string) {
  await checkArchive('pnpm ' + version, pnpmUrl(version))
}

export async function fetchPnpm(version: string, staging: string, progress: Progress) {
  const archive = join(staging, '_download', 'pnpm.tgz')
  await downloadFile(pnpmUrl(version), archive, progress)
  const dir = join(staging, 'resources', 'primary-runtime', 'dependencies', 'pnpm')
  await mkdir(dir, { recursive: true })
  await run(tarCommand(), ['-xf', archive, '-C', dir, '--strip-components=1'], staging)
  const cli = 'pnpm.mjs'
  if (!existsSync(join(dir, 'bin', cli))) throw new Error('pnpm CLI 缺失，请选择提供 JS CLI 的版本')
  const win = process.platform === 'win32'
  const bin = join(dirname(dir), 'node', 'bin')
  const wrapper = win
    ? '@"%~dp0node.exe" "%~dp0..\\..\\pnpm\\bin\\' + cli + '" %*\r\n'
    : '#!/bin/sh\ndir=$(dirname "$0")\nexec "$dir/node" "$dir/../../pnpm/bin/' + cli + '" "$@"\n'
  await writeFile(join(bin, win ? 'pnpm.cmd' : 'pnpm'), wrapper, { mode: 0o755 })
}

interface PythonBuild {
  url: string
  sha256?: string
}

async function resolvePythonBuild(version: string): Promise<PythonBuild> {
  if (process.platform === 'win32') {
    return { url: 'https://www.python.org/ftp/python/' + version + '/python-' + version + '-embed-amd64.zip' }
  }
  const key = 'cpython-' + version + '-linux-x86_64-gnu'
  const response = await fetch('https://raw.githubusercontent.com/astral-sh/uv/main/crates/uv-python-managed/download-metadata.json')
  if (!response.ok) throw new Error('读取 Python 发行清单失败 HTTP ' + response.status)
  const builds = await response.json() as Record<string, { url: string; sha256: string }>
  const build = builds[key]
  if (!build?.sha256 || !build.url.startsWith('https://github.com/astral-sh/python-build-standalone/releases/download/')) {
    throw new Error('未找到可移植 Python ' + key)
  }
  return build
}

export async function checkPythonVersion(version: string) {
  const build = await resolvePythonBuild(version)
  await checkArchive('Python ' + version, build.url)
  return build
}

export async function fetchPython(version: string, build: PythonBuild, staging: string, progress: Progress) {
  const win = process.platform === 'win32'
  const dir = join(staging, 'resources', 'primary-runtime', 'dependencies', 'python')
  await mkdir(dir, { recursive: true })
  if (win) {
    const file = 'python-' + version + '-embed-amd64.zip'
    const zip = join(staging, '_download', file)
    await downloadFile(build.url, zip, progress)
    await run(tarCommand(), ['-xf', zip, '-C', dir], staging)
    await mkdir(join(dir, 'Lib', 'site-packages'), { recursive: true })
    const tag = version.split('.').slice(0, 2).join('')
    await appendFile(join(dir, 'python' + tag + '._pth'), '\nLib/site-packages\n')
    if (!existsSync(join(dir, 'python.exe'))) throw new Error('Python 运行时缺失')
    return
  }
  const archive = join(staging, '_download', 'python.tar.gz')
  await downloadFile(build.url, archive, progress, build.sha256)
  await run(tarCommand(), ['-xf', archive, '-C', dir, '--strip-components=1'], staging)
  const interpreter = 'python' + version.split('.').slice(0, 2).join('.')
  if (!existsSync(join(dir, 'bin', interpreter))) throw new Error('Python 运行时缺失')
  for (const alias of ['python', 'python3']) {
    const file = join(dir, 'bin', alias)
    await unlink(file)
    await symlink(interpreter, file)
  }
}

export async function writeRuntimeManifest(staging: string, config: PackConfig) {
  const manifest = {
    desktopVersion: config.dshVersion,
    platform: process.platform,
    arch: 'x64',
    node: config.nodePackages,
    pnpm: config.pnpmVersion,
    python: config.pythonVersion,
    pythonPackages: {}
  }
  await writeFile(join(staging, 'resources', 'primary-runtime', 'runtime.json'), JSON.stringify(manifest, null, 2))
}
