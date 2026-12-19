import { spawn } from 'node:child_process'
import { existsSync, createWriteStream } from 'node:fs'
import { mkdir, cp, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  DSH_PACKAGE,
  DSH_REGISTRY,
  NODE_MIRROR,
  PNPM_PACKAGE,
  PNPM_VERSION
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
      shell: process.platform === 'win32',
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

async function downloadFile(url: string, dest: string): Promise<void> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`下载失败 ${url}：HTTP ${response.status}`)
  if (!response.body) throw new Error(`下载失败 ${url}：响应无内容`)
  await mkdir(dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(dest))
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

/** 下载并解压随包 Node 运行时到 staging/resources/runtime */
export async function fetchNodeRuntime(
  version: string,
  platform: NodeJS.Platform,
  stagingDir: string,
  log?: LogFn
): Promise<string> {
  const file = platform === 'win32'
    ? `node-v${version}-win-x64.zip`
    : `node-v${version}-linux-x64.tar.xz`
  const archive = join(stagingDir, '_download', file)
  const runtimeDir = join(stagingDir, 'resources', 'runtime')
  await mkdir(runtimeDir, { recursive: true })
  log?.(`下载 ${file}`)
  await downloadFile(`${NODE_MIRROR}v${version}/${file}`, archive)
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

/** 安装 DSH 与 pnpm 依赖，并复制到 staging/resources/node_modules */
export async function fetchDshAndPnpm(
  dshVersion: string,
  stagingDir: string,
  log?: LogFn
): Promise<string> {
  const depsDir = join(stagingDir, '_deps')
  await mkdir(depsDir, { recursive: true })
  const manifest = {
    name: 'dsh-offline-dependencies',
    private: true,
    version: '1.0.0',
    dependencies: {
      [DSH_PACKAGE]: dshVersion,
      [PNPM_PACKAGE]: PNPM_VERSION
    }
  }
  await writeFile(join(depsDir, 'package.json'), JSON.stringify(manifest, null, 2), 'utf-8')
  log?.(`安装 ${DSH_PACKAGE}@${dshVersion} 与 ${PNPM_PACKAGE}@${PNPM_VERSION}`)
  await run(
    npmCommand(),
    ['install', `--registry=${DSH_REGISTRY}`, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'],
    depsDir,
    log
  )
  // pnpm 的原生二进制由 install.js 落盘；--ignore-scripts 跳过了它，这里单独补跑，
  // 保证员工机离线安装插件时不依赖临时下载。
  const pnpmDir = join(depsDir, 'node_modules', 'pnpm')
  log?.('安装 pnpm 原生二进制（离线插件安装需要）')
  await run(process.execPath, [join(pnpmDir, 'install.js')], pnpmDir, log)

  const source = join(depsDir, 'node_modules')
  const target = join(stagingDir, 'resources', 'node_modules')
  await cp(source, target, { recursive: true })
  const dshBin = join(target, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const pnpmDirCopied = join(target, 'pnpm')
  const nativePnpm = join(pnpmDirCopied, process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
  const pnpmFallback = join(pnpmDirCopied, 'bin', 'pnpm.mjs')
  if (!existsSync(dshBin)) throw new Error(`DSH CLI 缺失：${dshBin}`)
  if (!existsSync(nativePnpm) && !existsSync(pnpmFallback)) {
    throw new Error(`pnpm CLI 缺失：${nativePnpm} / ${pnpmFallback}`)
  }
  return target
}
