import { build } from 'electron-builder'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { mkdir, rename, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { installerName, type PackConfig } from '../../shared/types'
import type { LogFn } from './materials'

/** 调用 electron-builder 产出安装包，并按约定重命名产物 */
export async function buildInstaller(
  stagingDir: string,
  config: PackConfig,
  log?: LogFn
): Promise<string[]> {
  const isWindows = config.packageType === 'windows-exe'
  const icon = join(stagingDir, 'icon.ico')
  await mkdir(config.outputDir, { recursive: true })

  // electron-builder 自身下载 Electron 二进制时也要走国内镜像
  process.env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??= 'https://npmmirror.com/mirrors/electron-builder-binaries/'

  log?.(isWindows ? '正在生成 Windows 安装包…' : '正在生成方德桌面安装包…')
  const workOutput = join(stagingDir, `dsh-builder-out-${randomUUID()}`)
  // 无签名证书时避免解压 winCodeSign 所需的符号链接权限。
  const signing = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)
  try {
    const results = await build({
      projectDir: stagingDir,
      x64: true,
      config: {
        appId: 'com.internal.dsh.offline',
        productName: 'DeepSeek Harness',
        // DSH 的菜单依赖 CSS Anchor Positioning，与官方 Desktop 使用相同版本。
        electronVersion: '44.11.5',
        defaultArch: 'x64',
        directories: { output: workOutput },
        files: [
          'main.js', 'runtime.cjs', 'index.html', 'login.html', 'login-preload.js', 'workspace-preload.js', 'icon.png', 'app-config.json',
          {
            from: 'resources/node_modules',
            to: 'dsh/node_modules',
            filter: ['**/*', '!.bin/**', '!.package-lock.json']
          }
        ],
        // 保留 npm 未提升的嵌套依赖。原生库、辅助程序及其配套文件需要真实路径。
        includeSubNodeModules: true,
        asar: { smartUnpack: false },
        asarUnpack: [
          '**/node_modules/{node-pty,koffi,@koromix/*,@img/*,@vscode/ripgrep*,@swc/core-*,node-addon-require-builtin-*,sherpa-onnx-*}/**/*',
          '**/node_modules/@deepseek-ai/{libreoffice-kit*,dsh-app-cast,dsh-cua-*,dsh-session-log-export}/**/*',
          '**/node_modules/{base64-js,brotli,clone,dfa,fast-deep-equal,fflate,fontkit,pako,restructure,saxes,tiny-inflate,unicode-properties,unicode-trie,xmlchars}/**/*',
          '**/*.{node,dll,exe,so,so.*,dylib}'
        ],
        npmRebuild: false,
        extraResources: ['icon.png', 'tray.ico', 'icon.ico'],
        afterPack: async ({ appOutDir }) => {
          const root = join(appOutDir, 'resources')
          const runtime = join(root, 'runtime')
          await mkdir(join(runtime, 'cli'), { recursive: true })
          await mkdir(join(runtime, 'bin'), { recursive: true })
          // staging 与输出目录同卷，直接移动已准备好的目录，避免逐个复制大文件。
          await rename(join(stagingDir, 'resources', 'primary-runtime'), join(runtime, 'primary-runtime'))
          await rename(join(stagingDir, 'plugin-launcher.js'), join(runtime, 'cli', 'plugin-launcher.js'))
          await writeFile(join(runtime, 'versions.json'), JSON.stringify({
            schemaVersion: 1, node: config.nodePackages, pnpm: config.pnpmVersion, python: config.pythonVersion
          }, null, 2))
          if (isWindows) {
            await writeFile(join(runtime, 'bin', 'node.cmd'), '@"%~dp0..\\primary-runtime\\dependencies\\node\\bin\\node.exe" %*\r\n')
            if (!signing) await applyIcon(join(appOutDir, 'DeepSeek Harness.exe'), icon, config.productVersion)
            await writeManifest(appOutDir, stagingDir)
          }
          log?.('正在压缩应用文件…')
        },
        win: isWindows ? { target: ['nsis'], icon, signAndEditExecutable: signing } : undefined,
        linux: isWindows ? undefined : { target: ['deb'] },
        deb: isWindows ? undefined : {
          maintainer: 'AngelUnseen <AngelUnseen@users.noreply.github.com>',
          afterInstall: join(stagingDir, 'deb-postinstall.sh'),
          fpm: ['--before-install', join(stagingDir, 'deb-preinstall.sh')]
        },
        nsis: {
          script: join(stagingDir, 'offline.nsi'),
          installerLanguages: ['zh_CN'],
          installerIcon: icon,
          uninstallerIcon: icon,
          packElevateHelper: false,
          preCompressedFileExtensions: [],
          oneClick: false,
          allowToChangeInstallationDirectory: true,
          createDesktopShortcut: true
        }
      }
    })

    const installer = results.find((file) => file.endsWith(isWindows ? '.exe' : '.deb'))
    if (!installer) throw new Error('electron-builder 未返回安装包')
    const target = join(config.outputDir, installerName(config))
    log?.('正在保存安装包…')
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await pipeline(createReadStream(installer), createWriteStream(temp, { flags: 'wx' }))
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
    return [target]
  } finally {
    await rm(workOutput, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
      console.error(error)
    })
  }
}

async function applyIcon(file: string, icon: string, version: string) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = await import('resedit')
  const exe = NtExecutable.from(await readFile(file))
  const resources = NtExecutableResource.from(exe)
  const icons = Data.IconFile.from(await readFile(icon)).icons.map(item => item.data)
  const [group] = Resource.IconGroupEntry.fromEntries(resources.entries)
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons)
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    info.setFileVersion(version.split('-')[0])
    info.setProductVersion(version.split('-')[0])
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.setStringValues(lang, {
        ProductVersion: version, FileVersion: version,
        ProductName: 'DeepSeek Harness', FileDescription: 'DeepSeek Harness',
        OriginalFilename: 'DeepSeek Harness.exe', InternalName: 'DeepSeek Harness'
      })
    }
    info.outputToResourceEntries(resources.entries)
  }
  resources.outputResource(exe)
  await writeFile(file, Buffer.from(exe.generate()))
}

// 卸载清单嵌入卸载器，目录只做非递归清理，保留安装后新增的文件。
async function writeManifest(root: string, stagingDir: string) {
  const files: string[] = []
  const dirs: string[] = []
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    const path = relative(root, join(entry.parentPath, entry.name))
    if (path.length > 900 || /[\r\n*?]/.test(path) || entry.isSymbolicLink()) {
      throw new Error('无法安全记录卸载文件 ' + path)
    }
    if (entry.isDirectory()) dirs.push('D' + path)
    else files.push('F' + path)
  }
  dirs.sort((a, b) => b.length - a.length)
  await writeFile(join(stagingDir, 'installed-files.txt'), [...files, ...dirs, ''].join('\r\n'), 'utf16le')
}
