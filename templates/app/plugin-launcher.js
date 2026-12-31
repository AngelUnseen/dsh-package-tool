const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const resourcesDir = process.env.DSH_RESOURCES_DIR
const dshBin = path.join(resourcesDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const pnpmCli = path.join(process.env.DSH_PRIMARY_RUNTIME, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')

async function main() {
  if (process.platform === 'win32' && process.send) {
    process.dshPickDirectory = require(path.join(resourcesDir, '..', '..', 'app.asar', 'workspace-picker.cjs')).pick
  }
  const { runCli } = await import(pathToFileURL(dshBin).href)
  const env = {
    PATH: process.env.PATH || '',
    NODE_OPTIONS: '',
    NODE_PATH: ''
  }
  // runCli 的包管理器子进程也使用当前 profile 的仓库配置。
  for (const key of ['npm_config_registry', 'npm_config_userconfig', 'pnpm_config_registry', 'pnpm_config_npmrc_auth_file']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (!fs.existsSync(pnpmCli)) throw new Error('随包 pnpm 缺失')
  const node = path.join(process.env.DSH_PRIMARY_RUNTIME, 'dependencies', 'node', 'bin',
    process.platform === 'win32' ? 'node.exe' : 'node')
  const packageManager = { command: node, args: [pnpmCli], env }

  await runCli({ packageManager })
}

main().catch((error) => {
  process.stderr.write(`plugin launcher failed: ${error && error.stack ? error.stack : String(error)}\n`)
  process.exit(1)
})
