const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const config = require('./app-config.json')

// 把插件目标拆成包名与 --registry 选项。
// 每行形如 "pkg@ver --registry <url>"、"pkg@ver --registry=<url>" 或 "pkg@ver"；
// --registry 可选。DSH 只识别以 --registry= 开头的独立参数，故统一转成等号形式，
// 否则它会被当成包名的一部分，registry 不生效。
function parsePluginTargets(raw) {
  const unquote = value => value.replace(/^["']|["']$/g, '')
  const packages = []
  const registries = []
  for (const line of String(raw || '').split(/[\n,]/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean)
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token === '--registry') {
        const url = tokens[i + 1]
        if (url && !url.startsWith('-')) {
          registries.push(unquote(url))
          i++
        }
      } else if (token.startsWith('--registry=')) {
        const url = unquote(token.slice('--registry='.length))
        if (url) registries.push(url)
      } else if (!token.startsWith('-')) {
        packages.push(token)
      }
    }
  }
  return {
    packages,
    registryFlags: [...new Set(registries)].map(url => `--registry=${url}`)
  }
}

function pluginBatches(raw, registry) {
  // 未设置默认仓库时保留旧版整批传参方式。
  if (!registry) return [parsePluginTargets(raw)]
  const groups = new Map()
  for (const line of String(raw || '').split(/[\n,]/)) {
    const { packages, registryFlags } = parsePluginTargets(line)
    if (!packages.length) continue
    const flag = registryFlags.at(-1) || '--registry=' + registry
    if (!groups.has(flag)) groups.set(flag, { packages: [], registryFlags: [flag] })
    groups.get(flag).packages.push(...packages)
  }
  return [...groups.values()]
}

// Electron 主进程与 DEB 无界面安装进程共用同一份运行环境和 profile 迁移逻辑。
function createRuntime(packagedResources, dataDir, log) {
  const resourcesDir = path.join(packagedResources, 'dsh.asar', 'dsh')
  const runtime = path.join(packagedResources, 'runtime')
  const primaryRuntime = path.join(runtime, 'primary-runtime')
  const dependencies = path.join(primaryRuntime, 'dependencies')
  const nodeDir = path.join(dependencies, 'node', 'bin')
  // 与 DSH CLI 共用数据根目录。Electron 的企业登录 Cookie 和日志仍归本应用管理。
  const home = require('node:os').homedir()
  const configuredHome = process.env.DSH_HOME?.trim() || '~/.dsh'
  const dshHome = path.resolve(configuredHome.replace(/^~(?=$|[\\/])/, () => home))
  const legacyHome = path.join(dataDir, 'dsh-home')
  const dshLauncher = path.join(runtime, 'cli', 'plugin-launcher.js')
  const registry = config.npmRegistry?.trim()
  const npmrc = path.join(dataDir, 'npm', '.npmrc')
  if (registry) {
    fs.mkdirSync(path.dirname(npmrc), { recursive: true })
    fs.writeFileSync(npmrc, 'registry=' + registry + '\n', { mode: 0o600 })
  }

  function childEnv(extra = {}) {
    const env = { ...process.env, ...extra }
    if (registry) {
      // Windows 创建子进程时会合并大小写不同的同名变量。
      for (const key of Object.keys(env)) {
        if (/^p?npm_config_(registry|userconfig|npmrc_auth_file|@[^:]+:registry)$/i.test(key)) delete env[key]
      }
      env.npm_config_registry = registry
      env.npm_config_userconfig = npmrc
      env.pnpm_config_registry = registry
      env.pnpm_config_npmrc_auth_file = npmrc
    }
    env.DSH_HOME = dshHome
    env.DSH_RESOURCES_DIR = resourcesDir
    // 使用 Electron 的 Node 模式读取 dsh.asar 内的 ESM 和原生模块。
    env.ELECTRON_RUN_AS_NODE = '1'
    delete env.ELECTRON_NO_ASAR
    env.NODE_OPTIONS = ''
    env.NODE_PATH = ''
    delete env.PYTHONHOME
    delete env.PYTHONPATH
    env.PYTHONNOUSERSITE = '1'
    env.DSH_PRIMARY_RUNTIME = primaryRuntime
    const pythonDir = path.join(dependencies, 'python', process.platform === 'win32' ? '' : 'bin')
    env.PYTHON = path.join(pythonDir, process.platform === 'win32' ? 'python.exe' : 'python3')
    env.PATH = [nodeDir, pythonDir, env.PATH || env.Path || ''].join(path.delimiter)
    if (process.platform === 'win32') env.Path = env.PATH
    return env
  }

  // pnpm 11 的 hoisted 布局复制后仍记录旧的绝对路径。只修正从本应用迁移的默认位置。
  async function repairMigratedStore(profile, previous) {
    const modules = path.join(profile, 'node_modules')
    const manifest = path.join(modules, '.modules.yaml')
    if (!fs.existsSync(manifest)) return
    const raw = await fs.promises.readFile(manifest, 'utf8')
    let state
    try {
      state = JSON.parse(raw)
    } catch {
      return // 旧版 pnpm 使用 YAML
    }
    if (state?.nodeLinker !== 'hoisted' || typeof state.virtualStoreDir !== 'string' ||
        !path.isAbsolute(state.virtualStoreDir) ||
        path.relative(path.join(previous, 'node_modules', '.pnpm'), state.virtualStoreDir) ||
        !path.relative(previous, profile)) return
    state.virtualStoreDir = path.join(modules, '.pnpm')
    const temp = manifest + '.' + process.pid + '.tmp'
    await fs.promises.writeFile(temp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' })
    try {
      await fs.promises.rename(temp, manifest)
    } finally {
      await fs.promises.rm(temp, { force: true })
    }
    log('已修复迁移后的 pnpm 虚拟存储路径：' + state.virtualStoreDir)
  }

  async function prepareProfile() {
    fs.mkdirSync(dshHome, { recursive: true })
    const profile = path.join(dshHome, 'profiles', config.profile)
    log('DSH profile 目录：' + profile)
    const previous = path.join(legacyHome, 'profiles', config.profile)
    if (fs.existsSync(path.join(profile, 'package.json'))) return repairMigratedStore(profile, previous)
    if (!fs.existsSync(profile) && fs.existsSync(path.join(previous, 'package.json'))) {
      // 只迁移缺失的 profile，不把两个数据根中的凭据或数据库逐文件混合。
      const parent = path.dirname(profile)
      await fs.promises.mkdir(parent, { recursive: true })
      const staging = await fs.promises.mkdtemp(path.join(parent, '.offline-import-'))
      try {
        await fs.promises.cp(previous, staging, { recursive: true, verbatimSymlinks: true })
        await fs.promises.rename(staging, profile)
        await repairMigratedStore(profile, previous)
        log('已从旧版私有目录复制 profile，原目录保留：' + previous)
        return
      } catch (error) {
        await fs.promises.rm(staging, { recursive: true, force: true })
        throw error
      }
    }
    if (config.profile === 'web') return
    // --from-default-profile 会覆盖已有配置，仅用于首次创建。
    if (fs.existsSync(profile) && fs.readdirSync(profile).length) throw new Error('配置目录不完整，请检查 ' + profile)
    const { execFile } = require('node:child_process')
    await require('node:util').promisify(execFile)(process.execPath, [
      dshLauncher, '--profile', config.profile, '--from-default-profile', 'web', '--help'
    ], { cwd: dshHome, env: childEnv(), windowsHide: true, timeout: 60000 })
  }

  async function installPlugins() {
    const batches = pluginBatches(config.pluginTargets, registry)
    const count = batches.reduce((sum, batch) => sum + batch.packages.length, 0)
    if (!count) {
      log('未配置要安装的插件。')
      return
    }
    await prepareProfile()
    for (const batch of batches) await installBatch(batch)
    log('插件安装完成（' + count + ' 个）。')
  }

  async function installBatch({ packages, registryFlags }) {
    for (const name of packages) log('正在安装插件：' + name)
    const args = ['plugin', '--profile', config.profile, 'add', ...packages, ...registryFlags]
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [dshLauncher, ...args], {
        cwd: dshHome,
        env: childEnv(),
        windowsHide: true
      })
      let stderr = ''
      child.stdout?.on('data', (chunk) => log(chunk))
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString()
        log(chunk)
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`插件安装失败（退出码 ${code}）：${stderr.slice(-500)}`))
        }
      })
    })
  }

  return { dshHome, dshLauncher, childEnv, prepareProfile, installPlugins }
}

module.exports = createRuntime
module.exports.parsePluginTargets = parsePluginTargets
module.exports.pluginBatches = pluginBatches
