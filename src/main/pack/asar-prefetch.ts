import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { join, resolve } from 'node:path'
import type { LogFn } from './materials'

interface FileSet {
  src: string
  files: string[]
  metadata: Map<string, Stats>
  transformedFiles?: Map<number, string | Buffer>
}

interface Archive {
  destination: string
  outFile: string
  unpackedDest: string
  options: unknown
  src: string
  unpackPattern?: (file: string, stat: Stats) => boolean
  pack(sets: FileSet[], packager: unknown): Promise<void>
}

const maxBytes = 96 * 1024 * 1024
const maxFiles = 100000

// 24.13.3 的 ASAR 写入器会为校验和写入分别打开源文件。
// 只填充它现有的 transformedFiles，保留原文件顺序、解包逻辑和完整性算法。
export async function prefetchSmallFiles(sets: FileSet[], unpack: Archive['unpackPattern'],
  progress: (done: number, total: number) => void, budget = maxBytes) {
  const prepared = sets.map(set => ({ ...set, transformedFiles: new Map(set.transformedFiles) }))
  const queue: { set: number; index: number; size: number }[] = []
  for (const [id, set] of prepared.entries()) {
    for (const [index, file] of set.files.entries()) {
      const stat = set.metadata.get(file)
      if (!stat?.isFile() || stat.size > 16384 || set.transformedFiles.has(index) || unpack?.(file, stat)) continue
      queue.push({ set: id, index, size: stat.size })
    }
  }
  // 同一预算优先覆盖更多小文件，再按原顺序读取，避免打乱目录局部性。
  queue.sort((a, b) => a.size - b.size)
  let total = 0
  for (const item of queue) {
    if (item.size > budget || total === maxFiles) break
    budget -= item.size
    total++
  }
  queue.length = total
  queue.sort((a, b) => a.set - b.set || a.index - b.index)
  if (!total) return prepared
  progress(0, total)
  let next = 0
  let done = 0
  let error: unknown
  async function worker() {
    while (!error && next < total) {
      const { set, index, size } = queue[next++]
      const { files, transformedFiles } = prepared[set]
      try {
        const data = await readFile(files[index])
        if (data.length !== size) throw new Error('打包期间文件大小发生变化：' + files[index])
        transformedFiles.set(index, data)
        progress(++done, total)
      } catch (cause) {
        error = cause
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  if (error) throw error
  return prepared
}

// 仅修改独立构建进程中当前 staging 的文件集。拆包依赖 24.13.3 的内部接口。
export async function withAsarPrefetch<T>(dir: string, log: LogFn, phase: LogFn, work: () => Promise<T>, split = false) {
  const load = createRequire(require.resolve('electron-builder'))
  if (load('app-builder-lib/package.json').version !== '24.13.3') {
    if (split) throw new Error('独立依赖归档要求 electron-builder 24.13.3')
    log('当前打包器版本使用默认归档流程')
    return work()
  }
  const proto: Archive = load('app-builder-lib/out/asar/asarUtil').AsarPackager.prototype
  const original = proto.pack
  proto.pack = async function (sets, packager) {
    if (resolve(this.src) !== resolve(dir)) return original.call(this, sets, packager)
    let last = -1
    const prepared = await prefetchSmallFiles(sets, this.unpackPattern, (done, total) => {
      const percent = Math.floor(done * 100 / total)
      if (percent < 100 && percent < last + 10 && done !== 0) return
      last = percent
      log(`预读应用小文件 ${done}/${total}（${percent}%）`)
      phase(`prefetch:${done}:${total}`)
    })
    log('正在校验并写入应用归档…')
    phase('archive')
    if (!split) return original.call(this, prepared, packager)
    const isDependency = (set: FileSet) => resolve(set.src) === resolve(dir, 'resources/node_modules')
    const deps = prepared.filter(isDependency)
    if (!deps.length) throw new Error('未找到独立 DSH 依赖文件集')
    const Packer = load('app-builder-lib/out/asar/asarUtil').AsarPackager
    const stable: Archive = new Packer(this.src, this.destination, this.options, this.unpackPattern)
    stable.outFile = join(this.destination, 'dsh.asar')
    stable.unpackedDest = stable.outFile + '.unpacked'
    await original.call(stable, deps, packager)
    await original.call(this, prepared.filter(set => !isDependency(set)), packager)
  }
  try {
    return await work()
  } finally {
    proto.pack = original
  }
}
