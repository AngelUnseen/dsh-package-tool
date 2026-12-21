import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, open, readdir, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import type { CacheReport } from '../../shared/types'
import { cacheRoot } from './cache'
import { electronVersion } from './build-tools'

async function info(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// cache-v1 文件名只有摘要。读取文件头即可区分安装包、未压缩 tar 和下载包。
async function classify(file: string) {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(512)
    await handle.read(buf)
    const header = buf.toString('latin1')
    if (header.startsWith('MZ') || header.startsWith('!<arch>\n')) return 'installer'
    if (header.startsWith('node_modules/')) return 'deps'
    if (header.slice(257, 262) === 'ustar') return 'app'
    return 'materials'
  } finally {
    await handle.close()
  }
}

async function sizeOf(file: string): Promise<number> {
  const stat = await info(file)
  if (!stat || stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  if (process.platform === 'linux') {
    const { stdout } = await promisify(execFile)('du', ['-sb', '--', file])
    return Number.parseInt(stdout, 10)
  }
  let size = 0
  for (const name of await readdir(file)) size += await sizeOf(join(file, name))
  return size
}

export async function inventory(selected: string[], docker = false, root = cacheRoot(),
  base = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
): Promise<CacheReport> {
  const report: CacheReport = { items: [], warnings: [] }
  const prefix = docker ? 'docker:' : 'local:'
  const groups = new Map<string, string[]>()
  const labels: Record<string, string> = {
    materials: '运行时与 DSH 下载包', deps: 'DSH 依赖', app: '预构建应用', installer: '最终安装包'
  }
  const directory = await info(root)
  if (directory?.isSymbolicLink()) throw new Error('不支持清理链接目录')
  if (directory?.isDirectory()) {
    const files = await readdir(root, { withFileTypes: true })
    const names = new Set(files.filter(f => f.isFile()).map(f => f.name))
    // 只处理工具发布的摘要文件及其数据，不递归删除自定义缓存根目录。
    for (const name of names) {
      const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(name)
      if (!match || !names.has(match[1] + '.sha256')) continue
      const path = join(root, name)
      const id = await classify(path)
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(path, join(root, match[1] + '.sha256'))
    }
  }
  // 只列出当前打包版本实际使用的工具，不清空用户的共享 npm 或 Electron 目录。
  if (base) {
    const win = process.platform === 'win32'
    const suffix = docker ? '' : '（共享）'
    const electron = join(base, 'electron', ...(win ? ['Cache'] : []))
    const builder = join(base, 'electron-builder', ...(win ? ['Cache'] : []))
    labels.electron = 'Electron ' + electronVersion + suffix
    labels.tools = (win ? 'NSIS 及资源' : 'FPM') + suffix
    groups.set('electron', [join(electron, 'electron-v' + electronVersion + '-' + process.platform + '-x64.zip')])
    groups.set('tools', win
      ? ['nsis-3.0.4.1', 'nsis-resources-3.4.1'].map(dir => join(builder, 'nsis', dir))
      : [join(builder, 'fpm', 'fpm-1.9.3-2.3.1-linux-x86_64')])
  }
  if (docker) {
    labels.npm = 'npm 下载缓存'
    groups.set('npm', ['/cache/.npm/_cacache'])
  }
  for (const [key, label] of Object.entries(labels)) {
    const id = prefix + key
    let bytes = 0
    for (const file of new Set(groups.get(key))) {
      try {
        if (selected.includes(id) && await info(file)) {
          // 不跨符号链接或 Windows 目录联接清理共享工具。
          if (relative(file, await realpath(file)) !== '') throw new Error('缓存路径已重定向')
          await rm(file, { force: true, recursive: key === 'tools' || key === 'npm' })
        }
        bytes += await sizeOf(file)
      } catch {
        if (!report.warnings.includes(label + ' 操作未完成')) report.warnings.push(label + ' 操作未完成')
        bytes += await sizeOf(file).catch(() => 0)
      }
    }
    if (bytes || key !== 'app' || process.platform === 'win32') report.items.push({ id, label, bytes })
  }
  return report
}
