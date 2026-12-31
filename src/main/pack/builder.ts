import { electronVersion, prepareBuildTools } from './build-tools'
import { withAsarPrefetch } from './asar-prefetch'
import { withWindowsBuildLock } from './build-lock'
import { build } from 'electron-builder'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, readdirSync, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { chmod, copyFile, mkdir, rename, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { installerName, type PackConfig } from '../../shared/types'
import { digest, key, lookup, publish, timed } from './cache'
import { baseId, collectBase, collectRuntime, collectShell, includeBase, lookupBase, saveBase } from './base'
import { expandRuntime, prepareDependencies, type LogFn } from './materials'

// 桌面入口直接使用 /opt 下的 PNG。builder 24 会把单个 PNG 额外映射到
// hicolor/0x0，触发 GTK 重建共享图标缓存。仅移除本应用的冗余映射。
export async function omitDebThemeIcon(options: unknown) {
  if (!Array.isArray(options) || !Array.isArray(options[0])) return false
  const args = options[0]
  for (let i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === 'string' &&
      /=\/usr\/share\/icons\/hicolor\/[^/]+\/apps\/DeepSeek Harness\.png$/.test(args[i])) {
      args.splice(i, 1)
    }
  }
  return false // 继续执行 FPM
}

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
    }))
    // 成品包含动态配置。独立 DSH 归档只依赖构建规则和依赖内容。
    const downloads = await downloadHashes(stagingDir)
    const appKey = signing ? undefined : await snapshotId(stagingDir, dependencies.hash, isWindows, downloads)
    const level = process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL || '5'
    const stableKey = baseId(dependencies.hash, isWindows, isWindows ? level : undefined)
    const target = join(config.outputDir, installerName(config))
    const installerId = appKey && await installerCacheId(stagingDir, config, appKey)
    const hit = installerId && await timed(log, '校验安装包缓存', () => lookup(installerId, log))
    if (hit) {
      phase('reuse')
      await timed(log, '复用安装包', () => saveInstaller(hit, target, true))
      return [target]
    }
    const shellKey = 'Electron:' + key('shell-v1', electronVersion, process.platform, process.arch,
      require('electron-builder/package.json').version, isWindows ? level : '')
    const runtimeKey = runtimeId(downloads, isWindows, level)
    const [base, shell, environment] = await timed(log, '检查基础资源', () => Promise.all(
      [stableKey, shellKey, runtimeKey].map(id => signing ? undefined : lookupBase(id, log))))
    const runtimeDir = environment?.dir || join(workOutput, 'environment')
    const shellDir = shell?.dir || join(workOutput, 'shell')
    const baseDir = base?.dir || join(workOutput, 'base')
    startTools(!shell)
    if (!environment) await expandRuntime(stagingDir, config, log)
    if (!base) {
      await dependencies.restore()
      if (isWindows) await adaptWorkspacePicker(stagingDir, log)
    }
    phase('electron')
    log('正在准备 Electron 应用…')
    await tools
    let start = performance.now()
    const report = (label: string) => {
      log(label + ' 耗时 ' + ((performance.now() - start) / 1000).toFixed(1) + ' 秒')
      start = performance.now()
    }
    const run = () => build({
      projectDir: stagingDir,
      effectiveOptionComputed: isWindows ? undefined : omitDebThemeIcon,
      x64: true,
      config: {
        compression: 'normal',
        appId: 'com.internal.dsh.offline',
        productName: 'DeepSeek Harness',
        // DSH 的菜单依赖 CSS Anchor Positioning，与官方 Desktop 使用相同版本。
        electronVersion,
        electronDist: shell ? resolve(shell.dir, 'dist') : undefined,
        defaultArch: 'x64',
        directories: { output: workOutput },
        files: [
          ...(isWindows ? [] : ['update-launcher.sh']),
          'main.js', 'runtime.cjs', 'data-dir.cjs', 'web-supervisor.cjs', 'session-reporter.cjs', 'no-official-account.yml', 'updater.cjs', 'update-launcher.ps1', 'auto-update.cjs', 'update-notice.html', 'update-notice-preload.js', 'about.html', 'about-preload.js', 'workspace-picker.cjs', 'password-store.cjs', 'shortcuts-store.cjs', 'shortcuts-protocol.cjs', 'index.html', 'login.html', 'gate.css', 'login-preload.js', 'workspace-preload.js', 'icon.png', 'app-config.json',
          ...(base ? [] : [{
            from: 'resources/node_modules',
            to: 'dsh/node_modules',
            filter: ['**/*', '!.bin/**', '!.package-lock.json']
          }])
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
          const root = join(appOutDir, 'resources')
          const stable = base || await timed(log, '准备独立基础资源', () => collectBase(root, baseDir, isWindows, level))
          if (!base && !signing) await timed(log, '缓存基础资源', () => saveBase(stableKey, stable))
            .catch(error => log('无法保存基础资源缓存：' + error))
          const framework = shell || await timed(log, '准备 Electron 基础文件', () =>
            collectShell(appOutDir, shellDir, isWindows, level))
          const runtimes = environment || await timed(log, '准备独立运行时', () =>
            collectRuntime(stagingDir, runtimeDir, isWindows, level))
          if (!signing) {
            if (!shell) await saveBase(shellKey, framework).catch(error => log('无法缓存 Electron：' + error))
            if (!environment) await saveBase(runtimeKey, runtimes).catch(error => log('无法缓存运行时：' + error))
          }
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
          // 依赖目录由独立运行时提供，runtime.json 随 DSH 版本变化。
          await mkdir(join(runtime, 'primary-runtime'), { recursive: true })
          await copyFile(join(stagingDir, 'resources/primary-runtime/runtime.json'), join(runtime, 'primary-runtime/runtime.json'))
          await rename(join(stagingDir, 'plugin-launcher.js'), join(runtime, 'cli', 'plugin-launcher.js'))
          await writeFile(join(runtime, 'versions.json'), JSON.stringify({
            schemaVersion: 1, node: config.nodePackages, pnpm: config.pnpmVersion, python: config.pythonVersion
          }, null, 2))
          if (isWindows) {
            await writeFile(join(runtime, 'bin', 'node.cmd'), '@"%~dp0..\\primary-runtime\\dependencies\\node\\bin\\node.exe" %*\r\n')
            if (!signing) await timed(log, '写入主程序图标和版本', () =>
              applyIcon(join(appOutDir, 'DeepSeek Harness.exe'), icon, config.productVersion))
            phase('manifest')
            await includeBase(stagingDir, { base: stable, shell: framework, runtime: runtimes })
            await timed(log, '生成卸载清单', () => writeManifest(appOutDir, stagingDir, [...stable.paths, ...framework.paths, ...runtimes.paths]))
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
          fpm: ['--before-install', join(stagingDir, 'deb-preinstall.sh'),
            ...[baseDir, runtimeDir, join(shellDir, 'payload')].map(dir => resolve(dir) + '/=/opt/DeepSeek Harness')]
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
    const assemble = () => base ? run() : withAsarPrefetch(stagingDir, log, phase, run, true)
    const execute = () => isWindows ? monitorWindowsOutput(workOutput, log, phase, assemble) : assemble()
    let results: Awaited<ReturnType<typeof build>>
    try {
      results = await timed(log, 'electron-builder', execute, !isWindows)
    } catch (error) {
      // 预下载失败后由 electron-builder 自行下载，网络抖动时可能直接失败。
      // 此时尚未进入 afterPack，组装目录完整，补做预下载并清理输出后重试一次。
      if (!isWindows || packaged || !toolsFailed) throw error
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
export async function writeManifest(root: string, stagingDir: string, paths: string[]) {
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
  const seen = new Set(dirs)
  for (const path of paths) {
    if (path.startsWith('F')) files.push(path)
    else if (!seen.has(path)) { dirs.push(path); seen.add(path) }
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

async function downloadHashes(dir: string) {
  const download = join(dir, '_download')
  const files = (await readdir(download)).sort()
  return Promise.all(files.map(async name => [name, await digest(join(download, name))] as const))
}

export function runtimeId(downloads: ReadonlyArray<readonly [string, string]>, windows: boolean, level: string) {
  const runtime = downloads.filter(([name]) => name !== 'dsh.tgz')
  return '运行时:' + key('runtime-v2', windows, process.arch, windows ? level : '', runtime)
}

// 归档规则、Electron 版本或运行时加工逻辑改变时同步更新版本。
export async function snapshotId(dir: string, dependencies: string, windows = true, downloads?: Awaited<ReturnType<typeof downloadHashes>>) {
  const inputs = [
    ...(windows ? [] : ['update-launcher.sh', 'deb-update.sh']),
    'package.json', 'main.js', 'runtime.cjs', 'data-dir.cjs', 'web-supervisor.cjs', 'session-reporter.cjs', 'no-official-account.yml', 'updater.cjs', 'update-launcher.ps1', 'auto-update.cjs', 'update-notice.html', 'update-notice-preload.js', 'about.html', 'about-preload.js', 'workspace-picker.cjs', 'password-store.cjs', 'shortcuts-store.cjs', 'shortcuts-protocol.cjs', 'index.html', 'login.html', 'gate.css', 'login-preload.js',
    'workspace-preload.js', 'icon.png', 'icon.ico', 'tray.ico', 'app-config.json', 'plugin-launcher.js',
    'resources/primary-runtime/runtime.json'
  ]
  const hashes = []
  for (const file of inputs) hashes.push(await digest(join(dir, file)))
  for (const [name, hash] of downloads ?? await downloadHashes(dir)) {
    inputs.push('_download/' + name)
    hashes.push(hash)
  }
  const platform = windows ? 'win' : 'linux'
  const prefix = windows ? 'Windows 预构建应用:' : '方德应用:'
  return prefix + key(electronVersion + '-' + platform + '-x64-v4', dependencies, inputs, hashes)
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
  return '最终安装包:' + key(config.packageType === 'fangde-deb' ? 'installer-deb-v2' : 'installer-layers-v1', appKey, inputs, hashes,
    require('electron-builder/package.json').version, process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL)
}
