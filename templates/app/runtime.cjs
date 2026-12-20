const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const config = require('./app-config.json')

// Electron 主进程与 DEB 无界面安装进程共用同一份运行环境和 profile 迁移逻辑。
module.exports = function createRuntime(packagedResources, dataDir, log) {
  const resourcesDir = path.join(__dirname, 'dsh')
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

  function childEnv(extra = {}) {
    const env = { ...process.env, ...extra }
    env.DSH_HOME = dshHome
    env.DSH_RESOURCES_DIR = resourcesDir
    // 使用 Electron 的 Node 模式读取 app.asar 内的 ESM 和原生模块。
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

  async function prepareProfile() {
    fs.mkdirSync(dshHome, { recursive: true })
    const profile = path.join(dshHome, 'profiles', config.profile)
    log('DSH profile 目录：' + profile)
    if (fs.existsSync(path.join(profile, 'package.json'))) return
    const previous = path.join(legacyHome, 'profiles', config.profile)
    if (!fs.existsSync(profile) && fs.existsSync(path.join(previous, 'package.json'))) {
      // 只迁移缺失的 profile，不把两个数据根中的凭据或数据库逐文件混合。
      const parent = path.dirname(profile)
      await fs.promises.mkdir(parent, { recursive: true })
      const staging = await fs.promises.mkdtemp(path.join(parent, '.offline-import-'))
      try {
        await fs.promises.cp(previous, staging, { recursive: true, verbatimSymlinks: true })
        await fs.promises.rename(staging, profile)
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
    const targets = String(config.pluginTargets || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean)
    const names = targets.filter(s => !s.startsWith('--'))
    if (!names.length) {
      log('未配置挂载插件。')
      return
    }
    await prepareProfile()
    for (const name of names) log('正在挂载插件：' + name)
    const args = ['plugin', '--profile', config.profile, 'add', ...targets]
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
    log('插件挂载完成（' + names.length + ' 个）。')
  }

  return { dshHome, dshLauncher, childEnv, prepareProfile, installPlugins }
}
