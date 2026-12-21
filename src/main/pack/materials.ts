import type { PackConfig } from '../../shared/types'
import { cached, digest, key, timed } from './cache'
import { spawn } from 'node:child_process'
import { existsSync, createWriteStream } from 'node:fs'
import { copyFile, stat, readdir, mkdir, writeFile, appendFile, symlink, unlink } from 'node:fs/promises'
import { join, dirname, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { adaptShortcuts } from './shortcuts'
import {
  DSH_PACKAGE,
  DSH_REGISTRY,
  NODE_MIRROR
} from '../../shared/constants'

export type LogFn = (message: string) => void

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
  const response = await fetch(url, { signal: AbortSignal.timeout(600000), headers: { 'Accept-Encoding': 'identity' } })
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
  if (!received || (total && received !== total)) throw new Error('下载不完整 ' + url)
  if (checksum && hash.digest('hex') !== checksum) throw new Error('Python 下载校验失败')
  progress(received, received)
}

export async function extractNode(stagingDir: string, archive: string) {
  const platform = process.platform
  const node = join(stagingDir, 'resources', 'primary-runtime', 'dependencies', 'node')
  const runtimeDir = platform === 'win32' ? join(node, 'bin') : node
  await mkdir(join(node, 'node_modules'), { recursive: true })
  await mkdir(runtimeDir, { recursive: true })
  await run(tarCommand(), ['-xf', archive, '-C', runtimeDir, '--strip-components=1'], stagingDir)
  const actual = platform === 'win32' ? join(runtimeDir, 'node.exe') : join(runtimeDir, 'bin', 'node')
  if (!existsSync(actual)) throw new Error(`Node 运行时解压结果缺失：${actual}`)
}

export async function installDsh(staging: string, log: LogFn) {
  const dir = join(staging, 'resources')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-offline-dependencies', private: true,
    dependencies: { [DSH_PACKAGE]: 'file:../_download/dsh.tgz' }
  }))
  const bin = join(dir, 'primary-runtime', 'dependencies', 'node', 'bin')
  const win = process.platform === 'win32'
  const npm = join(bin, win ? 'node_modules' : '../lib/node_modules', 'npm', 'bin', 'npm-cli.js')
  await run(join(bin, win ? 'node.exe' : 'node'), [npm, 'install', '--registry=' + DSH_REGISTRY, '--ignore-scripts',
    '--prefer-offline', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error'], dir, log)
  if (!existsSync(join(dir, 'node_modules', DSH_PACKAGE, 'lib', 'bin.js'))) throw new Error('DSH CLI 缺失')
  await adaptShortcuts(dir, log)
}

function pnpmUrl(version: string) {
  return DSH_REGISTRY + '/pnpm/-/pnpm-' + version + '.tgz'
}

export async function extractPnpm(staging: string) {
  const archive = join(staging, '_download', 'pnpm.tgz')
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

export async function extractPython(version: string, staging: string, archive: string) {
  const win = process.platform === 'win32'
  const dir = join(staging, 'resources', 'primary-runtime', 'dependencies', 'python')
  await mkdir(dir, { recursive: true })
  if (win) {
    await run(tarCommand(), ['-xf', archive, '-C', dir], staging)
    await mkdir(join(dir, 'Lib', 'site-packages'), { recursive: true })
    const tag = version.split('.').slice(0, 2).join('')
    await appendFile(join(dir, 'python' + tag + '._pth'), '\nLib/site-packages\n')
    if (!existsSync(join(dir, 'python.exe'))) throw new Error('Python 运行时缺失')
    return
  }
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

export function archiveTree(dir: string, file: string, ...entries: string[]) {
  return run(tarCommand(), ['-cf', file, '-C', dir, ...entries], dir)
}

export function restoreTree(dir: string, file: string) {
  return run(tarCommand(), ['-xf', file, '-C', dir], dir)
}

export async function prepareDependencies(dir: string, log: LogFn, onMiss?: () => void) {
  const node = (await readdir(join(dir, '_download'))).find(file => file.startsWith('node-v'))
  if (!node) throw new Error('缺失 Node.js 归档')
  const id = 'DSH 依赖:' + key('shortcuts-v1', process.platform, process.arch, DSH_REGISTRY,
    await digest(join(dir, '_download', 'dsh.tgz')),
    await digest(join(dir, '_download', node)))
  const resources = join(dir, 'resources')
  let installed = false
  const archive = await cached(id, async file => {
    onMiss?.()
    await timed(log, 'npm 安装依赖', () => installDsh(dir, log))
    installed = true
    await timed(log, '保存依赖', () => archiveTree(resources, file, 'node_modules'))
  }, log)
  return {
    hash: extname(archive).slice(1),
    async restore() {
      if (!installed) await timed(log, '恢复依赖', () => restoreTree(resources, archive))
    }
  }
}

export async function prepareMaterials(dir: string, config: PackConfig, log: LogFn, phase: (name: string) => void,
  progress: Progress = () => {}) {
  const win = process.platform === 'win32'
  const node = 'node-v' + config.nodePackages + (win ? '-win-x64.zip' : '-linux-x64.tar.xz')
  const py = config.pythonVersion
  const download = join(dir, '_download')
  await mkdir(download, { recursive: true })
  const sizes = new Map<string, [number, number | undefined]>()
  async function get(name: string, file: string, url: string, checksum?: string) {
    return timed(log, '准备 ' + name, async () => {
      const report: Progress = (received, total) => {
        sizes.set(name, [received, total])
        const all = [...sizes.values()]
        progress(all.reduce((sum, item) => sum + item[0], 0),
          all.length === 4 && all.every(item => item[1]) ? all.reduce((sum, item) => sum + item[1]!, 0) : undefined)
      }
      const source = await cached(name + ':' + url, path => {
        phase('download')
        return downloadFile(url, path, report, checksum)
      }, log, checksum)
      const dest = join(download, file)
      await copyFile(source, dest)
      const { size } = await stat(dest)
      report(size, size)
      return dest
    })
  }
  async function python() {
    const build = await resolvePythonBuild(py)
    const file = win ? 'python-' + py + '-embed-amd64.zip' : 'python.tar.gz'
    const mirror = process.env.DSH_PYTHON_MIRROR
    const checksum = process.env.DSH_PYTHON_SHA256
    if (win && mirror?.startsWith('https://') && checksum && /^[a-f0-9]{64}$/i.test(checksum)) {
      try {
        return await get('Python', file, new URL(py + '/' + file, mirror.replace(/\/?$/, '/')).href, checksum.toLowerCase())
      } catch {
        log('Python 镜像不可用，回退到官方源')
      }
    }
    return get('Python', file, build.url, win ? checksum?.toLowerCase() : build.sha256)
  }
  phase('materials')
  // 等所有并行写入结束后才允许调用方删除工作目录。
  const nodeReady = get('Node.js', node, NODE_MIRROR + 'v' + config.nodePackages + '/' + node)
    .then(path => timed(log, '解压 Node.js', () => extractNode(dir, path)))
  const pythonReady = python().then(path => timed(log, '解压 Python', () => extractPython(py, dir, path)))
  const dshReady = get('DSH', 'dsh.tgz', DSH_REGISTRY + '/' + DSH_PACKAGE + '/-/dsh-' + config.dshVersion + '.tgz')
  const pnpmDownload = get('pnpm', 'pnpm.tgz', pnpmUrl(config.pnpmVersion))
  // pnpm 会在 Node 的 bin 中写入启动脚本，需等待 Node 解压完毕。
  const pnpmReady = Promise.all([nodeReady, pnpmDownload])
    .then(() => timed(log, '解压 pnpm', () => extractPnpm(dir)))
  const results = await Promise.allSettled([nodeReady, pythonReady, dshReady, pnpmDownload, pnpmReady])
  for (const result of results) if (result.status === 'rejected') throw result.reason
  phase('extract-runtime')
  await writeRuntimeManifest(dir, config)
}
