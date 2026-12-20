import { build } from 'electron-builder'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { link, mkdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??= 'https://npmmirror.com/mirrors/electron-builder-binaries/'

  log?.(isWindows ? '正在生成 Windows NSIS 安装包…' : '正在生成方德 linux-x64.deb 安装包…')
  const workOutput = join(tmpdir(), `dsh-builder-out-${randomUUID()}`)
  // 无签名证书时避免解压 winCodeSign 所需的符号链接权限。
  const signing = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)
  try {
    const results = await build({
      projectDir: stagingDir,
      x64: true,
      config: {
        appId: 'com.internal.dsh.offline',
        productName: `dsh-${config.installerVersion}-${config.profile}`,
        electronVersion: '30.5.1',
        defaultArch: 'x64',
        directories: { output: workOutput },
        files: ['main.js', 'plugin-launcher.js', 'index.html'],
        npmRebuild: false,
        extraResources: ['app-config.json'],
        afterPack: async ({ appOutDir }) => {
          const source = join(stagingDir, archiveName)
          const dest = join(appOutDir, 'resources', archiveName)
          // 同卷直接链接只读物料，避开 Windows copyfile 对大文件的锁冲突。
          try {
            await link(source, dest)
            log?.('已硬链接离线物料')
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (!code || !['EXDEV', 'EPERM', 'ENOTSUP', 'EINVAL', 'EBUSY'].includes(code)) throw error
            log?.('无法硬链接，流式写入离线物料')
            await pipeline(createReadStream(source), createWriteStream(dest, { flags: 'wx' }))
          }
        },
        win: isWindows ? { target: ['nsis'], signAndEditExecutable: signing } : undefined,
        linux: isWindows ? undefined : { target: ['deb'] },
        nsis: {
          oneClick: false,
          allowToChangeInstallationDirectory: true,
          createDesktopShortcut: true
        }
      }
    })

    const suffix = isWindows ? 'win-x64.exe' : 'linux-x64.deb'
    const installer = results.find((file) => file.endsWith(isWindows ? '.exe' : '.deb'))
    if (!installer) throw new Error('electron-builder 未返回安装包')
    const target = join(config.outputDir, `dsh-${config.installerVersion}-${config.profile}-${suffix}`)
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await pipeline(createReadStream(installer), createWriteStream(temp, { flags: 'wx' }))
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
    log?.(`产出：${target}`)
    return [target]
  } finally {
    await rm(workOutput, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
      log?.(`清理临时输出失败：${error.message}`)
    })
  }
}
