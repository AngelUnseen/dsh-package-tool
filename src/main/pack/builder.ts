import { build } from 'electron-builder'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { PackConfig } from '../../shared/types'
import type { LogFn } from './materials'

/** 调用 electron-builder 产出安装包，并按约定重命名产物 */
export async function buildInstaller(
  stagingDir: string,
  config: PackConfig,
  log?: LogFn
): Promise<string[]> {
  const isWindows = config.packageType === 'windows-exe'
  const archiveName = isWindows ? 'resources.zip' : 'resources.tar.gz'
  await mkdir(config.outputDir, { recursive: true })

  // electron-builder 自身下载 Electron 二进制时也要走国内镜像
  process.env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'

  log?.(isWindows ? '正在生成 Windows NSIS 安装包…' : '正在生成方德 linux-x64.deb 安装包…')
  let results: string[] = []
  // Windows 实时防护会短暂锁定刚落盘的大文件；每次重试换全新输出目录，避开上次残留的锁定
  for (let attempt = 1; attempt <= 5; attempt++) {
    const workOutput = join(tmpdir(), `dsh-builder-out-${randomUUID()}`)
    try {
      results = await build({
        projectDir: stagingDir,
        x64: true,
        config: {
          appId: 'com.internal.dsh.offline',
          productName: `dsh-${config.installerVersion}-${config.profile}`,
          electronVersion: '30.5.1',
          defaultArch: 'x64',
          directories: { output: workOutput },
          files: ['main.js', 'plugin-launcher.js', 'index.html'],
          extraResources: [
            { from: archiveName, to: archiveName },
            { from: 'app-config.json', to: 'app-config.json' }
          ],
          win: isWindows ? { target: ['nsis'] } : undefined,
          linux: isWindows ? undefined : { target: ['deb'] },
          nsis: {
            oneClick: false,
            allowToChangeInstallationDirectory: true,
            createDesktopShortcut: true
          }
        }
      })
      break
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const transient = /EBUSY|EPERM|resource busy|locked|cannot execute/i.test(message)
      if (!transient || attempt === 5) throw error
      log?.(`文件被占用，第 ${attempt} 次重试（换用临时输出目录）…`)
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
    }
  }

  const suffix = isWindows ? 'win-x64.exe' : 'linux-x64.deb'
  const renamed: string[] = []
  for (const file of results) {
    const target = join(config.outputDir, `dsh-${config.installerVersion}-${config.profile}-${suffix}`)
    if (basename(file) !== basename(target)) await copyFile(file, target)
    renamed.push(target)
    log?.(`产出：${target}`)
  }
  return renamed
}
