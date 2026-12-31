import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { lstat, mkdir, open, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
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
async function classify(file: string): Promise<keyof typeof limits | 'base'> {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(512)
    await handle.read(buf)
    const header = buf.toString('latin1')
    if (header.startsWith('{"format":"dsh-base-1","layer":"shell",')) return 'shell'
    if (header.startsWith('{"format":"dsh-base-1","layer":"runtime",')) return 'runtime'
    if (header.startsWith('{"format":"dsh-base-1",')) return 'base'
    if (header.startsWith('MZ') || header.startsWith('!<arch>\n')) return 'installer'
    if (header.startsWith('node_modules/')) return 'deps'
    if (header.slice(257, 262) === 'ustar') return 'app'
    return 'materials'
  } finally {
    await handle.close()
  }
}

// 仅识别 cache-v1 的普通文件对及基础资源清单对应的目录。
async function* cacheFiles(root: string) {
  const directory = await info(root)
  if (directory?.isSymbolicLink()) throw new Error('不支持清理链接目录')
  if (!directory?.isDirectory()) return
  const files = await readdir(root, { withFileTypes: true })
  const names = new Set(files.filter(f => f.isFile()).map(f => f.name))
  for (const name of names) {
    const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(name)
    if (!match || !names.has(match[1] + '.sha256')) continue
    const data = join(root, name)
    const meta = join(root, match[1] + '.sha256')
    const format = await classify(data)
    const kind = format === 'base' ? 'app' : format
    const folder = ['base', 'shell', 'runtime'].includes(format) && (await info(data + '.base'))?.isDirectory() ? data + '.base' : undefined
    yield { data, meta, hash: match[2], kind, folder }
  }
}

const limits = { shell: 1, runtime: 1, app: 1, deps: 1, installer: 2, materials: Infinity }
const cacheBudget = 5 * 1024 ** 3

interface Entry {
  folder?: string
  data: string
  meta: string
  kind: keyof typeof limits
  bytes: number
  used: number
  current: string
  stale: boolean
}

// 先按类别保留最近使用的版本，再按全局使用时间控制专用缓存总量。
export async function planEviction(root = cacheRoot(), budget = cacheBudget) {
  const entries: Entry[] = []
  for await (const file of cacheFiles(root)) {
    const data = await info(file.data)
    const meta = await info(file.meta)
    if (!data?.isFile() || !meta?.isFile() || meta.size !== 64) continue
    const current = await readFile(file.meta, 'utf8')
    if (!/^[a-f0-9]{64}$/.test(current)) continue
    const stale = current !== file.hash
    // 同一键重新发布后可能留有旧数据。仅在当前数据仍存在时回收旧副本。
    if (stale && !(await info(file.meta.replace(/sha256$/, current)))?.isFile()) continue
    if (file.kind === 'materials') continue
    const bytes = data.size + (stale ? 0 : meta.size) + (file.folder ? await sizeOf(file.folder) : 0)
    entries.push({ ...file, current, stale, used: meta.mtimeMs, bytes })
  }
  const counts = { shell: 0, runtime: 0, app: 0, deps: 0, installer: 0, materials: 0 }
  const remove: Entry[] = []
  const keep: Entry[] = []
  let bytes = 0
  for (const entry of entries.sort((a, b) => b.used - a.used)) {
    if (entry.stale || ++counts[entry.kind] > limits[entry.kind]) remove.push(entry)
    else {
      keep.push(entry)
      bytes += entry.bytes
    }
  }
  while (bytes > budget && keep.length) {
    const oldest = keep.pop()!
    bytes -= oldest.bytes
    remove.push(oldest)
  }
  return { remove, remaining: bytes }
}

// 多个工具实例或 Docker 容器可能同时使用同一个目录。最后完成的任务负责回收。
// 心跳仅用于判断异常退出的任务，不依赖跨容器 PID。
export async function withCacheMaintenance<T>(log: (message: string) => void, work: () => Promise<T>) {
  const root = cacheRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const marker = join(root, '.pack-' + randomUUID())
  await writeFile(marker, '', { flag: 'wx' })
  const timer = setInterval(() => {
    const now = new Date()
    void utimes(marker, now, now).catch(() => {})
  }, 60000)
  timer.unref()
  let result: T
  try {
    // 先登记再等待，避免新任务在清理已开始后读取待删除的文件。
    while (await activeMarker(root, 'prune')) await sleep(100)
    result = await work()
  } finally {
    clearInterval(timer)
    await rm(marker, { force: true }).catch(error => log('无法移除打包标记：' + error))
  }
  await pruneCache(log, root)
  return result
}

async function activeMarker(root: string, kind: 'pack' | 'prune', own?: string) {
  for (const name of await readdir(root)) {
    if (name === own || !name.startsWith('.' + kind + '-') || !/^\.(pack|prune)-[a-f0-9-]{36}$/.test(name)) continue
    const marker = await info(join(root, name))
    if (marker?.isFile() && Date.now() - marker.mtimeMs < (kind === 'pack' ? 600000 : 30000)) return true
  }
  return false
}

export async function pruneCache(log: (message: string) => void, root = cacheRoot(), budget = cacheBudget) {
  let marker: string | undefined
  try {
    if (!(await info(root))) return
    const { remove } = await planEviction(root, budget)
    if (!remove.length) return
    const name = '.prune-' + randomUUID()
    await writeFile(join(root, name), '', { flag: 'wx' })
    marker = join(root, name)
    if (await activeMarker(root, 'pack') || await activeMarker(root, 'prune', name)) {
      return log('其他任务正在使用缓存，暂缓清理')
    }
    let freed = 0
    // 先处理共用同一元数据的旧副本，再处理当前版本。
    for (const entry of remove.sort((a, b) => Number(b.stale) - Number(a.stale))) {
      try {
        const meta = await info(entry.meta)
        if (!meta?.isFile() || meta.mtimeMs !== entry.used ||
          await readFile(entry.meta, 'utf8') !== entry.current) continue
        if (relative(entry.data, await realpath(entry.data)) || relative(entry.meta, await realpath(entry.meta))) continue
        if (entry.folder) {
          if (relative(entry.folder, await realpath(entry.folder))) continue
          await rm(entry.folder, { recursive: true })
        }
        await rm(entry.data)
        if (!entry.stale) await rm(entry.meta)
        freed += entry.bytes
      } catch (error) {
        log('跳过无法清理的缓存：' + error)
      }
    }
    if (freed) log('自动清理旧缓存，释放 ' + (freed / 1024 ** 2).toFixed(1) + ' MB')
  } catch (error) {
    log('自动清理缓存未完成：' + error)
  } finally {
    if (marker) await rm(marker, { force: true }).catch(error => log('无法移除清理标记：' + error))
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
    shell: 'Electron 基础文件', runtime: '已构建运行时',
    materials: '运行时与 DSH 下载包', deps: 'DSH 依赖', app: 'DSH 基础资源与旧预构建应用', installer: '最终安装包'
  }
  for await (const { data, meta, kind, folder } of cacheFiles(root)) {
    if (!groups.has(kind)) groups.set(kind, [])
    if (folder) groups.get(kind)!.push(folder)
    groups.get(kind)!.push(data, meta)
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
          await rm(file, { force: true, recursive: (['app', 'shell', 'runtime'].includes(key) && file.endsWith('.base')) || key === 'tools' || key === 'npm' })
        }
        bytes += await sizeOf(file)
      } catch {
        if (!report.warnings.includes(label + ' 操作未完成')) report.warnings.push(label + ' 操作未完成')
        bytes += await sizeOf(file).catch(() => 0)
      }
    }
    report.items.push({ id, label, bytes })
  }
  return report
}
