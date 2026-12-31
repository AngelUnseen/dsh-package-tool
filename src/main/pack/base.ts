import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, cp, readlink, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { cacheRoot, digest, key, lookup, publish } from './cache'
import type { LogFn } from './materials'

export interface Base {
  dir: string
  paths: string[]
}

export function baseId(dependencies: string, windows: boolean, level?: string) {
  return 'DSH 基础资源:' + key('split-v1', dependencies, windows, level, require('electron-builder/package.json').version)
}

async function files(dir: string) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('基础资源目录无效')
  const paths: string[] = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const name = relative(dir, join(entry.parentPath, entry.name))
    if ((!entry.isFile() && !entry.isDirectory() && !(process.platform === 'linux' && entry.isSymbolicLink())) || /[\r\n*?]/.test(name) || name.length > 900)
      throw new Error('无法记录基础资源 ' + name)
    paths.push((entry.isDirectory() ? 'D' : entry.isSymbolicLink() ? 'L' : 'F') + name)
  }
  return paths.sort()
}

async function fingerprint(dir: string) {
  const names = await files(dir)
  const entries = new Array(names.length)
  let cursor = 0
  async function worker() {
    while (cursor < names.length) {
      const index = cursor++
      const name = names[index]
      const path = join(dir, name.slice(1))
      if (name.startsWith('L')) {
        const target = await readlink(path)
        const dest = relative(dir, resolve(dirname(path), target))
        if (isAbsolute(target) || dest === '..' || dest.startsWith('..' + sep)) throw new Error('运行时链接越界')
        entries[index] = [name, target]
      } else {
        entries[index] = [name, name.startsWith('F') ? await digest(path) : '', (await lstat(path)).mode & 0o777]
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return key(entries)
}

export async function lookupBase(id: string, log: LogFn): Promise<Base | undefined> {
  try {
    const manifest = await lookup(id, () => {})
    if (!manifest) return
    const dir = manifest + '.base'
    const data = JSON.parse(await readFile(manifest, 'utf8'))
    if (data.format !== 'dsh-base-1' || data.hash !== await fingerprint(dir)) throw new Error('内容校验失败')
    log('复用已校验的 ' + id.split(':')[0])
    return { dir, paths: data.paths }
  } catch (error) {
    log('基础资源缓存不可用，将重新构建：' + error)
    return
  }
}

// 清单最后发布。每次生成独立目录，其他任务仍可继续读取旧版本。
export async function saveBase(id: string, base: Base) {
  const hash = await fingerprint(base.dir)
  const layer = id.startsWith('Electron:') ? 'shell' : id.startsWith('运行时:') ? 'runtime' : 'app'
  const json = JSON.stringify({ format: 'dsh-base-1', layer, hash, paths: base.paths, nonce: randomUUID() })
  await publish(id, async temp => {
    await writeFile(temp, json)
    const dest = join(cacheRoot(), key(id) + '.' + await digest(temp) + '.base')
    try {
      await cp(base.dir, dest, { recursive: true, verbatimSymlinks: true })
    } catch (error) {
      await rm(dest, { recursive: true, force: true })
      throw error
    }
  })
}

export async function collectBase(root: string, dir: string, windows: boolean, level: string): Promise<Base> {
  const resources = join(dir, 'resources')
  await mkdir(resources, { recursive: true })
  await rename(join(root, 'dsh.asar'), join(resources, 'dsh.asar'))
  await rename(join(root, 'dsh.asar.unpacked'), join(resources, 'dsh.asar.unpacked')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return finishLayer(dir, windows, level)
}

async function finishLayer(dir: string, windows: boolean, level: string): Promise<Base> {
  if (!windows) return { dir, paths: [] }
  const paths = await files(dir)
  const load = createRequire(require.resolve('electron-builder'))
  const bin = createRequire(load.resolve('app-builder-lib'))('7zip-bin').path7za
  const output = dir + '-compressed'
  await mkdir(output)
  await promisify(execFile)(bin, ['a', '-bd', '-t7z', '-mx=' + level, '-m0=LZMA2', resolve(output, 'base.7z'), '*'],
    { cwd: dir, windowsHide: true })
  return { dir: output, paths }
}

export async function collectRuntime(stage: string, dir: string, windows: boolean, level: string) {
  const target = join(dir, 'resources/runtime/primary-runtime')
  await mkdir(target, { recursive: true })
  await rename(join(stage, 'resources/primary-runtime/dependencies'), join(target, 'dependencies'))
  return finishLayer(dir, windows, level)
}

// Electron 主程序由 builder 从 dist 复制后改名，图标及版本只写入本次副本。
export async function collectShell(app: string, dir: string, windows: boolean, level: string) {
  const payload = join(dir, 'payload')
  await mkdir(payload, { recursive: true })
  const exe = windows ? 'DeepSeek Harness.exe' : 'DeepSeek Harness'
  for (const name of await readdir(app)) {
    if (name === exe || name === 'resources') continue
    await rename(join(app, name), join(payload, name))
  }
  // 应用归档和自定义图标只属于当前任务。
  for (const name of await readdir(join(app, 'resources'))) {
    if (['app.asar', 'app.asar.unpacked', 'tray.ico', 'icon.ico'].includes(name)) continue
    await mkdir(join(payload, 'resources'), { recursive: true })
    await rename(join(app, 'resources', name), join(payload, 'resources', name))
  }
  const result = await finishLayer(payload, windows, level)
  const root = windows ? result.dir : dir
  await mkdir(join(root, 'dist'))
  await copyFile(join(app, exe), join(root, 'dist', windows ? 'electron.exe' : 'electron'))
  return { dir: root, paths: result.paths }
}

export async function includeBase(stage: string, layers: Record<string, Base>) {
  const lines = Object.entries(layers).map(([name, layer]) => {
    const path = resolve(layer.dir, 'base.7z').replaceAll('$', () => '$$')
    return 'File /oname=$PLUGINSDIR\\' + name + '.7z "' + path + '"'
  })
  await writeFile(join(stage, 'base.nsh'), '\ufeff' + lines.join('\r\n') + '\r\n')
}
