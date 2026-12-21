const { mkdir, mkdtemp, rm, readFile, writeFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')
const { DEFAULT_CONFIG } = require('../out/ci/shared/types')
const m = require('../out/ci/main/pack/materials')
const { assembleApp } = require('../out/ci/main/pack/assemble')
const { buildInstaller } = require('../out/ci/main/pack/builder')

async function main() {
  if (process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)) {
    throw new Error('Requires Windows or Linux x64')
  }
  const c = {
    ...DEFAULT_CONFIG,
    productVersion: require('../package.json').version,
    authBaseUrl: 'http://127.0.0.1:18080',
    profile: 'dshci',
    packageType: process.platform === 'win32' ? 'windows-exe' : 'fangde-deb',
    outputDir: resolve('out/installers')
  }
  await mkdir(c.outputDir, { recursive: true })
  const dir = await mkdtemp(join(c.outputDir, '.dsh-'))
  try {
    await m.prepareMaterials(dir, c, console.log, () => {})
    await assembleApp(dir, c, console.log, process.cwd())
    if (process.platform === 'linux') {
      const file = join(dir, 'package.json')
      const pkg = JSON.parse(await readFile(file, 'utf8'))
      pkg.homepage ??= 'https://example.invalid/dsh-ci'
      pkg.author ??= 'DSH CI <ci@example.invalid>'
      await writeFile(file, JSON.stringify(pkg))
    }
    console.log(await buildInstaller(dir, c, console.log))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
