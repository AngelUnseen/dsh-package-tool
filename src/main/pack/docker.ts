import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { copyFile, cp, mkdir, open, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { installerName, type PackConfig } from '../../shared/types'
import { key, timed } from './cache'
import type { LogFn, Progress } from './materials'

const recipe = `FROM node:24-bookworm
WORKDIR /opt/dsh
RUN npm install --registry=https://registry.npmmirror.com --no-audit --no-fund --ignore-scripts electron-builder@24.13.3
ENV NODE_PATH=/opt/dsh/node_modules HOME=/cache
CMD ["node", "/input/main/docker-worker.js"]
`
export const image = 'dsh-package-tool:deb-' + key(recipe).slice(0, 12)
export class DockerError extends Error {}

export function useDocker(type: PackConfig['packageType'], platform = process.platform) {
  return platform === 'win32' && type === 'fangde-deb'
}

export function runDocker(args: string[], line: LogFn, input?: string): Promise<void> {
  return new Promise((ok, fail) => {
    const child = spawn('docker.exe', args, { windowsHide: true, shell: false })
    let tail = ''
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', text => {
        tail = (tail + '\n' + text).slice(-1500)
        line(text)
      })
    }
    child.stdin.on('error', () => { /* Docker 提前退出时以退出码和 stderr 为准 */ })
    child.stdin.end(input)
    child.once('error', error => fail(new DockerError(
      (error as NodeJS.ErrnoException).code === 'ENOENT' ? '未找到 Docker，请安装 Docker Desktop 并重新启动打包工具。' : error.message
    )))
    child.once('close', code => code === 0 ? ok() : fail(new DockerError('Docker 退出码 ' + code + tail)))
  })
}

export async function ensureImage(log: LogFn, diagnostic: LogFn, run = runDocker) {
  let os = ''
  try {
    await run(['info', '--format', '{{.OSType}}'], text => {
      if (text === 'linux' || text === 'windows') os = text
    })
  } catch (error) {
    diagnostic(String(error))
    if (error instanceof DockerError && error.message.includes('未找到 Docker')) throw error
    throw new DockerError('无法连接 Docker，请启动 Docker Desktop 并等待引擎就绪。')
  }
  if (os !== 'linux') throw new DockerError('请将 Docker Desktop 切换到 Linux 容器。')
  try {
    await run(['image', 'inspect', '--format', '{{.Id}}', image], diagnostic)
  } catch {
    log('首次准备方德构建镜像，下载 Node.js 和 electron-builder…')
    try {
      await run(['build', '--platform', 'linux/amd64', '--tag', image, '-'], diagnostic, recipe)
    } catch (error) {
      diagnostic(String(error))
      throw new DockerError('方德构建镜像准备失败，请检查 Docker Hub 和 npm 镜像网络，详见 pack.log。')
    }
  }
}

export function containerArgs(input: string, output: string) {
  return ['run', '--rm', '--init', '--platform', 'linux/amd64',
    '--volume', resolve(input) + ':/input:ro', '--volume', resolve(output) + ':/output',
    '--volume', 'dsh-package-linux-cache-v1:/cache', image]
}

export async function buildInDocker(dir: string, config: PackConfig, root: string, log: LogFn,
  diagnostic: LogFn, phase: LogFn, progress: Progress) {
  await timed(log, '检查 Docker Linux 构建环境', () => ensureImage(log, diagnostic))
  const input = join(dir, 'input')
  const output = join(dir, 'output')
  await mkdir(output)
  await cp(join(root, 'templates', 'app'), join(input, 'templates', 'app'), { recursive: true })
  await cp(join(__dirname, 'chunks'), join(input, 'main', 'chunks'), { recursive: true })
  await copyFile(join(__dirname, 'docker-worker.js'), join(input, 'main', 'docker-worker.js'))
  await writeFile(join(input, 'config.json'), JSON.stringify({ ...config, outputDir: '/output' }))
  const token = randomUUID()
  const args = containerArgs(input, output)
  args.splice(-1, 0, '--env', 'DSH_EVENT_TOKEN=' + token)
  try {
    await runDocker(args, text => {
      if (text.startsWith(token)) {
        try {
          const event = JSON.parse(text.slice(token.length))
          if (event.phase) phase(event.phase)
          if (event.message) log(event.message)
          if (event.download) progress(event.download.received, event.download.total)
          return
        } catch { /* 非结构化输出保留到诊断日志 */ }
      }
      diagnostic(text)
    })
  } catch (error) {
    diagnostic(String(error))
    throw new DockerError('方德容器构建失败，请检查 Docker 目录共享、网络和磁盘空间，详见 pack.log。')
  }
  const name = installerName(config)
  const file = join(output, name)
  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(8)
    await handle.read(header)
    if (header.toString() !== '!<arch>\n') throw new DockerError('方德安装包格式异常，未覆盖已有文件。')
  } finally {
    await handle.close()
  }
  const target = join(config.outputDir, name)
  await rename(file, target)
  return [target]
}
