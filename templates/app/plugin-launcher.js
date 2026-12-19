const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const resourcesDir = process.env.DSH_RESOURCES_DIR
const dshBin = path.join(resourcesDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const pnpmDir = path.join(resourcesDir, 'node_modules', 'pnpm')
const exePackage = process.platform === 'win32' ? '@pnpm/exe.win32-x64' : '@pnpm/exe.linux-x64'
const nativePnpm = path.join(
  resourcesDir,
  'node_modules',
  exePackage,
  process.platform === 'win32' ? 'pnpm.exe' : 'pnpm'
)
const pnpmMjs = path.join(pnpmDir, 'bin', 'pnpm.mjs')

async function main() {
  const { runCli } = await import(pathToFileURL(dshBin).href)
  const env = {
    PATH: process.env.PATH || '',
    NODE_OPTIONS: '',
    NODE_PATH: ''
  }
  const packageManager = fs.existsSync(nativePnpm)
    ? { command: nativePnpm, args: [], env }
    : { command: process.execPath, args: [pnpmMjs], env }

  await runCli({ packageManager })
}

main().catch((error) => {
  process.stderr.write(`plugin launcher failed: ${error && error.stack ? error.stack : String(error)}\n`)
  process.exit(1)
})
