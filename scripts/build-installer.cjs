const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ci-'))
  const progress = () => {}
  try {
    console.log('Downloading DSH and portable runtimes')
    await m.fetchDsh(c.dshVersion, dir, progress)
    const node = await m.fetchNodeRuntime(c.nodePackages, process.platform, dir, progress)
    await m.fetchPnpm(c.pnpmVersion, dir, progress)
    const build = await m.checkPythonVersion(c.pythonVersion)
    const python = await m.fetchPython(c.pythonVersion, build, dir, progress)
    await m.extractNode(dir, node)
    await m.extractPnpm(dir)
    await m.extractPython(c.pythonVersion, dir, python)
    await m.writeRuntimeManifest(dir, c)
    await m.installDsh(dir, console.log)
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
