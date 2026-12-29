import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function key(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function cacheRoot() {
  return process.env.DSH_PACK_CACHE || join(homedir(), '.dsh-package-tool', 'cache-v1')
}

// 只发布完整文件。并发任务使用独立临时文件，读取前验证内容。
export async function lookup(id: string,
  log: (message: string) => void, expected?: string) {
  const root = cacheRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const file = join(root, key(id))
  const meta = file + '.sha256'
  try {
    const saved = await readFile(meta, 'utf8')
    if (!/^[a-f0-9]{64}$/.test(saved)) return undefined
    const data = file + '.' + saved
    if ((!expected || expected === saved) && await digest(data) === saved) {
      // 只记录校验通过的命中。旧缓存的元数据修改时间即首次写入时间。
      const now = new Date()
      await utimes(meta, now, now).catch(error => log('无法记录缓存使用时间：' + error))
      log('复用已校验的 ' + id.split(':')[0])
      return data
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return undefined
}

export async function cached(id: string, produce: (file: string) => Promise<void>,
  log: (message: string) => void, expected?: string) {
  const hit = await lookup(id, log, expected)
  if (hit) return hit
  return publish(id, produce, expected)
}

export async function publish(id: string, produce: (file: string) => Promise<void>, expected?: string) {
  const file = join(cacheRoot(), key(id))
  await mkdir(cacheRoot(), { recursive: true, mode: 0o700 })
  const meta = file + '.sha256'
  const temp = file + '.' + randomUUID()
  try {
    await produce(temp)
    const hash = await digest(temp)
    if (expected && hash !== expected) throw new Error(id.split(':')[0] + ' SHA256 校验失败')
    await writeFile(temp + '.sha256', hash)
    const data = file + '.' + hash
    await rename(temp, data)
    await rename(temp + '.sha256', meta)
    return data
  } finally {
    await rm(temp, { force: true })
    await rm(temp + '.sha256', { force: true })
  }
}

export async function timed<T>(log: (message: string) => void, name: string, work: () => Promise<T>, heartbeat = true) {
  const start = performance.now()
  const elapsed = () => ((performance.now() - start) / 1000).toFixed(1) + ' 秒'
  log('开始 ' + name)
  const timer = heartbeat ? setInterval(() => log(name + ' 已用 ' + elapsed()), 30000) : undefined
  try {
    const result = await work()
    log('完成 ' + name + '，耗时 ' + elapsed())
    return result
  } catch (error) {
    log(name + ' 失败，耗时 ' + elapsed())
    throw error
  } finally {
    clearInterval(timer)
  }
}
