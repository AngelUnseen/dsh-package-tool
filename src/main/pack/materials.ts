import type { PackConfig, PackageType } from '../../shared/types'
import { cacheRoot, cached, digest, key, timed } from './cache'
import { spawn } from 'node:child_process'
import { existsSync, createWriteStream } from 'node:fs'
import { copyFile, stat, readdir, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { join, dirname, extname, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { adaptShortcuts } from './shortcuts'
import {
  DSH_PACKAGE,
  DSH_REGISTRY,
  NODE_MIRROR
} from '../../shared/constants'
import { getRelease, pythonArchive, targetWheels, type RuntimeTarget } from '../../shared/releases'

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
  if (checksum && hash.digest('hex') !== checksum) throw new Error('下载校验失败：' + basename(url))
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

/**
 * 解压官方 python-build-standalone 的 install_only_stripped 归档。
 * 归档顶层目录即 python/，解压到 dependencies 后得到 dependencies/python/，
 * 与 DSH 的 workspaceDependencyPaths 约定一致。
 */
export async function extractPython(version: string, staging: string, archive: string) {
  const dependencies = join(staging, 'resources', 'primary-runtime', 'dependencies')
  const dir = join(dependencies, 'python')
  await mkdir(dependencies, { recursive: true })
  await run(tarCommand(), ['-xf', archive, '-C', dependencies], staging)
  const tag = version.split('.').slice(0, 2).join('.')
  const interpreter = process.platform === 'win32' ? join(dir, 'python.exe') : join(dir, 'bin', 'python' + tag)
  if (!existsSync(interpreter)) throw new Error('Python 运行时缺失：' + interpreter)
  if (process.platform !== 'win32') {
    const bin = join(dir, 'bin')
    for (const alias of ['python', 'python3']) {
      const file = join(bin, alias)
      await rm(file, { force: true })
      await symlink('python' + tag, file)
    }
  }
}

/** wheel 是标准 zip，用随包 Python 的 zipfile 模块解压到 site-packages，跨平台一致 */
export async function installPythonWheels(version: string, staging: string, wheels: string[]) {
  const dir = join(staging, 'resources', 'primary-runtime', 'dependencies', 'python')
  const tag = version.split('.').slice(0, 2).join('.')
  const sitePackages = join(dir, ...(process.platform === 'win32' ? ['Lib'] : ['lib', 'python' + tag]), 'site-packages')
  await mkdir(sitePackages, { recursive: true })
  const python = join(dir, ...(process.platform === 'win32' ? ['python.exe'] : ['bin', 'python' + tag]))
  for (const wheel of wheels) {
    await run(python, ['-I', '-B', '-m', 'zipfile', '-e', wheel, sitePackages], staging)
  }
}

export async function writeRuntimeManifest(staging: string, config: PackConfig) {
  const release = getRelease(config.dshVersion)
  const manifest = {
    desktopVersion: config.dshVersion,
    platform: process.platform,
    arch: 'x64',
    node: release.node,
    pnpm: release.pnpm,
    python: release.python,
    // 与官方 lock.json 的 pythonPackages 一致，agent 的 load_workspace_dependencies 据此暴露预装库
    pythonPackages: release.pythonPackages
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
    await ensureNode(dir, node, log)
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

async function ensureNode(dir: string, node: string, log: LogFn) {
  if (!existsSync(join(dir, 'resources/primary-runtime/dependencies/node'))) {
    await timed(log, '解压 Node.js', () => extractNode(dir, join(dir, '_download', node)))
  }
}

// 首次下载时仍与网络并行解压。已有下载时推迟到成品和运行时均未命中。
export async function expandRuntime(dir: string, config: PackConfig, log: LogFn) {
  if (existsSync(join(dir, 'resources/primary-runtime/dependencies/pnpm'))) return
  const release = getRelease(config.dshVersion)
  const download = join(dir, '_download')
  const files = await readdir(download)
  const node = files.find(name => name.startsWith('node-v'))
  const python = files.find(name => name.startsWith('python-') && name.endsWith('.tar.gz'))
  if (!node || !python) throw new Error('缺失运行时归档')
  const wheels = targetWheels(release, config.packageType).map(wheel => join(download, basename(new URL(wheel.url).pathname)))
  const jobs = await Promise.allSettled([
    ensureNode(dir, node, log).then(() => timed(log, '解压 pnpm', () => extractPnpm(dir))),
    timed(log, '解压 Python', () => extractPython(release.python, dir, join(download, python)))
      .then(() => timed(log, '预装 Python 库', () => installPythonWheels(release.python, dir, wheels)))
  ])
  for (const job of jobs) if (job.status === 'rejected') throw job.reason
}

export async function prepareMaterials(dir: string, config: PackConfig, log: LogFn, phase: (name: string) => void,
  progress: Progress = () => {}) {
  const win = process.platform === 'win32'
  const packageType: PackageType = win ? 'windows-exe' : 'fangde-deb'
  const release = getRelease(config.dshVersion)
  const target: RuntimeTarget = release.targets[packageType]
  const wheels = targetWheels(release, packageType)
  const node = 'node-v' + release.node + (win ? '-win-x64.zip' : '-linux-x64.tar.xz')
  const pythonFile = 'python-' + release.python + '-install_only_stripped.tar.gz'
  const expected = 4 + wheels.length
  const download = join(dir, '_download')
  await mkdir(download, { recursive: true })
  const nodeUrl = NODE_MIRROR + 'v' + release.node + '/' + node
  const expand = !existsSync(join(cacheRoot(), key('Node.js:' + nodeUrl) + '.sha256'))
  const sizes = new Map<string, [number, number | undefined]>()
  async function get(name: string, file: string, url: string, checksum?: string) {
    return timed(log, '准备 ' + name, async () => {
      const report: Progress = (received, total) => {
        sizes.set(name, [received, total])
        const all = [...sizes.values()]
        progress(all.reduce((sum, item) => sum + item[0], 0),
          sizes.size === expected && all.every(item => item[1]) ? all.reduce((sum, item) => sum + item[1]!, 0) : undefined)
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
  phase('materials')
  const nodeReady = get('Node.js', node, nodeUrl)
    .then(path => expand ? timed(log, '解压 Node.js', () => extractNode(dir, path)) : undefined)
  const pythonReady = (async () => {
    const build = pythonArchive(release, target)
    let archive: string | undefined
    for (const url of build.urls) {
      try {
        archive = await get('Python', pythonFile, url, build.sha256)
        break
      } catch (error) {
        log('Python 源不可用，尝试下一个：' + String(error instanceof Error ? error.message : error))
      }
    }
    if (!archive) throw new Error('Python 运行时下载失败：所有来源均不可用')
    return archive
  })()
  const dshReady = get('DSH', 'dsh.tgz', DSH_REGISTRY + '/' + DSH_PACKAGE + '/-/dsh-' + config.dshVersion + '.tgz')
  const pnpmDownload = get('pnpm', 'pnpm.tgz', pnpmUrl(release.pnpm))
  const wheelsReady = Promise.all([
    pythonReady,
    ...wheels.map(wheel => get('wheel:' + basename(new URL(wheel.url).pathname), basename(new URL(wheel.url).pathname), wheel.url, wheel.sha256))
  ]).then(async ([archive, ...files]) => {
    if (!expand) return
    await timed(log, '解压 Python', () => extractPython(release.python, dir, archive))
    await timed(log, '预装 Python 库', () => installPythonWheels(release.python, dir, files))
  })
  // pnpm 会在 Node 的 bin 中写入启动脚本，需等待 Node 解压完毕。
  const pnpmReady = Promise.all([nodeReady, pnpmDownload])
    .then(() => expand ? timed(log, '解压 pnpm', () => extractPnpm(dir)) : undefined)
  const results = await Promise.allSettled([nodeReady, pythonReady, dshReady, pnpmDownload, pnpmReady, wheelsReady])
  for (const result of results) if (result.status === 'rejected') throw result.reason
  phase('extract-runtime')
  await mkdir(join(dir, 'resources/primary-runtime'), { recursive: true })
  await writeRuntimeManifest(dir, config)
}
