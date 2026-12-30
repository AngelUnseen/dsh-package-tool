import { electronVersion, prepareBuildTools } from './build-tools'
import { withAsarPrefetch } from './asar-prefetch'
import { withWindowsBuildLock } from './build-lock'
import { build } from 'electron-builder'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, readdirSync, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { chmod, copyFile, mkdir, rename, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { installerName, type PackConfig } from '../../shared/types'
import { digest, key, lookup, publish, timed } from './cache'
import { archiveTree, prepareDependencies, restoreTree, type LogFn } from './materials'

/** 调用 electron-builder 产出安装包，并按约定重命名产物 */
export async function buildInstaller(
  stagingDir: string,
  config: PackConfig,
  log: LogFn = () => {},
  phase: LogFn = () => {}
): Promise<string[]> {
  const run = () => buildPackage(stagingDir, config, log, phase)
  return config.packageType === 'windows-exe' ? withWindowsBuildLock(run) : run()
}

async function buildPackage(stagingDir: string, config: PackConfig, log: LogFn, phase: LogFn) {
  const isWindows = config.packageType === 'windows-exe'
  const icon = join(stagingDir, 'icon.ico')
  await mkdir(config.outputDir, { recursive: true })

  // 直连 CDN，避免 app-builder 在镜像入口 302 跳转时反复断连。
  const mirror = 'https://cdn.npmmirror.com/binaries/'
  process.env.ELECTRON_MIRROR ||= mirror + 'electron/'
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||= mirror + 'electron-builder-binaries/'

  log?.(isWindows ? '正在生成 Windows 安装包…' : '正在生成方德桌面安装包…')
  const workOutput = join(stagingDir, `dsh-builder-out-${randomUUID()}`)
  // 无签名证书时避免解压 winCodeSign 所需的符号链接权限。
  const signing = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)
  const previousLevel = process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
  const fast = config.compressionMode === 'fast'
  // builder 24 对 7z 的 normal 也使用 -mx=9。显式选择标准级别，降低压缩内存占用。
  if (isWindows) process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL = fast ? '1' : previousLevel || '5'
  let tools: Promise<void> | undefined
  let toolsFailed = false
  let packaged = false
  const startTools = (electron: boolean) => {
    tools ??= prepareBuildTools(isWindows, electron, log).catch(error => {
      toolsFailed = true
      log('预下载失败，交由 electron-builder 处理：' + error)
    })
  }
  try {
    const dependencies = await timed(log, '准备 DSH 依赖', () => prepareDependencies(stagingDir, log, () => {
      phase('install')
      startTools(true)
    }))
    // Windows 未签名输出可完整复用。模板、动态配置和运行时任一变化均重新组装。
    const appKey = signing ? undefined : await snapshotId(stagingDir, dependencies.hash, isWindows)
    const snapshot = isWindows ? appKey : undefined
    const target = join(config.outputDir, installerName(config))
    const installerId = appKey && await installerCacheId(stagingDir, config, appKey)
    const hit = installerId && await timed(log, '校验安装包缓存', () => lookup(installerId, log))
    if (hit) {
      phase('reuse')
      await timed(log, '复用安装包', () => saveInstaller(hit, target, true))
      return [target]
    }
    const archive = snapshot && await lookup(snapshot, log)
    const prepackaged = archive ? join(workOutput, 'win-unpacked') : undefined
    startTools(!archive)
    if (!archive) {
      await dependencies.restore()
      if (isWindows) await adaptWorkspacePicker(stagingDir, log)
    }
    phase('electron')
    log('正在准备 Electron 应用…')
    if (archive && prepackaged) {
      await mkdir(prepackaged, { recursive: true })
      await timed(log, '恢复 Electron 应用', () => restoreTree(prepackaged, archive))
      phase('manifest')
      await timed(log, '生成卸载清单', () => writeManifest(prepackaged, stagingDir))
      phase('compress')
    }
    if (archive) log('正在压缩应用文件…')
    let appDir: string | undefined
    await tools
    let start = performance.now()
    const report = (label: string) => {
      log(label + ' 耗时 ' + ((performance.now() - start) / 1000).toFixed(1) + ' 秒')
      start = performance.now()
    }
    const run = () => build({
      prepackaged,
      projectDir: stagingDir,
      x64: true,
      config: {
        compression: 'normal',
        appId: 'com.internal.dsh.offline',
        productName: 'DeepSeek Harness',
        // DSH 的菜单依赖 CSS Anchor Positioning，与官方 Desktop 使用相同版本。
        electronVersion,
        defaultArch: 'x64',
        directories: { output: workOutput },
        files: [
          ...(isWindows ? [] : ['update-launcher.sh']),
          'main.js', 'runtime.cjs', 'data-dir.cjs', 'web-supervisor.cjs', 'session-reporter.cjs', 'no-official-account.yml', 'updater.cjs', 'update-launcher.ps1', 'about.html', 'about-preload.js', 'workspace-picker.cjs', 'password-store.cjs', 'shortcuts-store.cjs', 'shortcuts-protocol.cjs', 'index.html', 'login.html', 'gate.css', 'login-preload.js', 'workspace-preload.js', 'icon.png', 'app-config.json',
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
        // extraResources 会从 app.asar 排除同名文件，登录页需要同目录的 icon.png。
        extraResources: ['tray.ico', 'icon.ico'],
        afterPack: async ({ appOutDir }) => {
          packaged = true
          report('Electron 准备及 ASAR 归档')
          appDir = appOutDir
          const root = join(appOutDir, 'resources')
          // Linux 窗口和托盘仍从 resources 读取 PNG。
          if (!isWindows) {
            await copyFile(join(stagingDir, 'icon.png'), join(root, 'icon.png'))
            const helper = join(root, 'deb-update.sh')
            await copyFile(join(stagingDir, 'deb-update.sh'), helper)
            await chmod(helper, 0o755)
          }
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
            report('运行时及图标处理')
            phase('manifest')
            await timed(log, '生成卸载清单', () => writeManifest(appOutDir, stagingDir))
          }
          start = performance.now()
          phase('compress')
          log('正在压缩应用文件…')
        },
        win: isWindows ? { target: ['nsis'], icon, signAndEditExecutable: signing } : undefined,
        linux: isWindows ? undefined : {
          target: ['deb'],
          executableName: 'DeepSeek Harness',
          icon: join(stagingDir, 'icon.png'),
          desktop: { Icon: '/opt/DeepSeek Harness/resources/icon.png' }
        },
        deb: isWindows ? undefined : {
          compression: fast ? 'gz' : 'xz',
          maintainer: 'AngelUnseen <AngelUnseen@users.noreply.github.com>',
          afterInstall: join(stagingDir, 'deb-postinstall.sh'),
          afterRemove: join(stagingDir, 'deb-postremove.sh'),
          fpm: ['--before-install', join(stagingDir, 'deb-preinstall.sh')]
        },
        nsis: {
          differentialPackage: false,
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
    const execute = () => isWindows
      ? monitorWindowsOutput(workOutput, log, phase, () =>
        archive ? run() : withAsarPrefetch(stagingDir, log, phase, run))
      : run()
    let results: Awaited<ReturnType<typeof build>>
    try {
      results = await timed(log, 'electron-builder', execute, !isWindows)
    } catch (error) {
      // 预下载失败后由 electron-builder 自行下载，网络抖动时可能直接失败。
      // 此时尚未进入 afterPack，组装目录完整，补做预下载并清理输出后重试一次。
      if (!isWindows || archive || packaged || !toolsFailed) throw error
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200)
      log('Windows 打包失败，补做预下载后重试一次：' + reason)
      await rm(workOutput, { recursive: true, force: true, maxRetries: 3 })
      await prepareBuildTools(true, true, log).catch(toolError => {
        log('预下载失败，交由 electron-builder 处理：' + toolError)
      })
      results = await timed(log, 'electron-builder', execute, !isWindows)
    }
    report('压缩及生成安装包')
    phase('save')
    const result = results.find((file) => file.endsWith(isWindows ? '.exe' : '.deb'))
    if (!result) throw new Error('electron-builder 未返回安装包')
    log('正在保存安装包…')
    if (installerId) {
      await timed(log, '保存安装包缓存', () => publish(installerId, file => copyFile(result, file)))
        .catch(error => log('无法保存安装包缓存：' + error))
    }
    start = performance.now()
    await saveInstaller(result, target, false)
    report('保存安装包')
    if (snapshot && appDir && !archive) {
      const source = appDir
      await timed(log, '保存预构建应用', () => publish(snapshot, file => archiveTree(source, file, '.')))
        .catch(error => log('无法保存预构建应用：' + error))
    }
    return [target]
  } finally {
    await tools
    if (previousLevel === undefined) delete process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
    else process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL = previousLevel
    await timed(log, '释放构建目录', () => rm(workOutput, { recursive: true, force: true, maxRetries: 3 })).catch((error) => {
      console.error(error)
    })
  }
}

// 仅报告真实写入量。输出压缩比未知，不用经过时间推算进度。
async function monitorWindowsOutput<T>(dir: string, log: LogFn, phase: LogFn, run: () => Promise<T>) {
  let compressed = ''
  let last = ''
  const timer = setInterval(() => {
    try {
      compressed ||= readdirSync(dir).find(name => name.endsWith('.nsis.7z')) || ''
      const file = compressed ? join(dir, compressed) : join(dir, 'win-unpacked', 'resources', 'app.asar')
      const mb = Math.floor(statSync(file).size / 1048576)
      const event = (compressed ? 'compress:' : 'archive:') + mb
      if (mb && event !== last) {
        last = event
        log((compressed ? '已生成压缩文件 ' : '已写入应用归档 ') + mb + ' MB')
        phase(event)
      }
    } catch {
      // 构建初期目录尚未创建，安装器完成时临时文件已移除。
    }
  }, 10000)
  try {
    return await run()
  } finally {
    clearInterval(timer)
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

// 只改暂存副本，已有的依赖缓存也能使用桌面选择器。
export async function adaptWorkspacePicker(dir: string, log: LogFn) {
  const file = join(dir, 'resources/node_modules/@deepseek-ai/dsh-host-directory-picker-native/lib/index.js')
  const source = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const marker = 'internals.pickWin32Dialog ?? pickWin32Directory'
  if (!source || source.includes('process.dshPickDirectory')) return
  if (source.split(marker).length !== 2) {
    log('未识别 DSH 目录选择器，保留原生实现')
    return
  }
  await writeFile(file, source.replace(marker, 'internals.pickWin32Dialog ?? process.dshPickDirectory ?? pickWin32Directory'))
  log('Windows 工作区使用 Electron 目录选择器')
}

// 归档规则、Electron 版本或运行时加工逻辑改变时同步更新版本。
export async function snapshotId(dir: string, dependencies: string, windows = true) {
  const inputs = [
    ...(windows ? [] : ['update-launcher.sh', 'deb-update.sh']),
    'package.json', 'main.js', 'runtime.cjs', 'data-dir.cjs', 'web-supervisor.cjs', 'session-reporter.cjs', 'no-official-account.yml', 'updater.cjs', 'update-launcher.ps1', 'about.html', 'about-preload.js', 'workspace-picker.cjs', 'password-store.cjs', 'shortcuts-store.cjs', 'shortcuts-protocol.cjs', 'index.html', 'login.html', 'gate.css', 'login-preload.js',
    'workspace-preload.js', 'icon.png', 'icon.ico', 'tray.ico', 'app-config.json', 'plugin-launcher.js',
    'resources/primary-runtime/runtime.json',
    ...(await readdir(join(dir, '_download'))).sort().map(file => '_download/' + file)
  ]
  const hashes = []
  for (const file of inputs) hashes.push(await digest(join(dir, file)))
  const platform = windows ? 'win' : 'linux'
  const prefix = windows ? 'Windows 预构建应用:' : '方德应用:'
  return prefix + key(electronVersion + '-' + platform + '-x64-v3', dependencies, inputs, hashes)
}

async function saveInstaller(source: string, target: string, cached: boolean) {
  const temp = target + '.' + randomUUID() + '.tmp'
  try {
    if (cached) await copyFile(source, temp)
    else {
      try {
        await rename(source, temp)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        await pipeline(createReadStream(source), createWriteStream(temp, { flags: 'wx' }))
      }
    }
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function installerCacheId(dir: string, config: PackConfig, appKey: string) {
  const scripts = config.packageType === 'windows-exe'
    ? ['offline.nsi', 'cleanup.cjs', 'plugin-targets.txt']
    : ['deb-preinstall.sh', 'deb-postinstall.sh', 'deb-postremove.sh']
  const hashes = await Promise.all(scripts.map(file => digest(join(dir, file))))
  const inputs = Object.entries(config).filter(([name]) => name !== 'outputDir').sort()
  return '最终安装包:' + key('installer-v1', appKey, inputs, hashes,
    require('electron-builder/package.json').version, process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL)
}
