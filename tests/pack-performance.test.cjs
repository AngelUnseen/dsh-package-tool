const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const ts = require('typescript')

// 在独立测试进程中直接加载源码，不依赖已经构建的 out。
require.extensions['.ts'] = (module, file) => {
  const source = require('node:fs').readFileSync(file, 'utf8')
  module._compile(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText, file)
}
const cache = require('../src/main/pack/cache')
const materials = require('../src/main/pack/materials')
const { DEFAULT_CONFIG } = require('../src/shared/types')
const { snapshotId } = require('../src/main/pack/builder')
const quiet = () => {}

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'pack-test-'))
  const old = process.env.DSH_PACK_CACHE
  process.env.DSH_PACK_CACHE = join(root, 'cache')
  t.after(async () => {
    if (old === undefined) delete process.env.DSH_PACK_CACHE
    else process.env.DSH_PACK_CACHE = old
    await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

test('重复命中、损坏重建，校验不符或写入失败不会发布', async t => {
  await fixture(t)
  let count = 0
  const get = () => cache.cached('DSH:1', file => fs.writeFile(file, String(++count)), quiet)
  const file = await get()
  assert.equal(await get(), file)
  assert.equal(count, 1)
  await fs.writeFile(file, 'broken')
  await get()
  assert.equal(count, 2)
  await assert.rejects(cache.cached('py', f => fs.writeFile(f, 'x'), quiet, 'wrong'), /SHA256/)
  await assert.rejects(cache.cached('node', async () => { throw Error('failed') }, quiet))
  assert.equal(await cache.lookup('py', quiet), undefined)
  assert.equal(await cache.lookup('node', quiet), undefined)
})

test('预构建应用只在模板、配置、物料与依赖一致时复用', async t => {
  const dir = await fixture(t)
  await fs.cp(join(__dirname, '../templates/app'), dir, { recursive: true })
  await fs.mkdir(join(dir, '_download'))
  await fs.mkdir(join(dir, 'resources/primary-runtime'), { recursive: true })
  await materials.writeRuntimeManifest(dir, DEFAULT_CONFIG)
  await fs.writeFile(join(dir, 'app-config.json'), '{}')
  const id = () => snapshotId(dir, 'deps')
  const first = await id()
  assert.equal(await id(), first)
  assert.notEqual(await snapshotId(dir, 'new'), first)
  for (const file of ['app-config.json', 'main.js', '_download/dsh.tgz']) {
    const before = await id()
    await fs.appendFile(join(dir, file), 'changed')
    assert.notEqual(await id(), before)
  }
})

test('四路并行，失败后等待所有写入结束', async t => {
  if (process.platform !== 'win32') return t.skip('Windows 下载源')
  const root = await fixture(t)
  let active = 0
  let max = 0
  t.mock.method(global, 'fetch', async () => {
    max = Math.max(max, ++active)
    await new Promise(resolve => setTimeout(resolve, 50))
    active--
    return new Response(null, { status: 404 })
  })
  await assert.rejects(materials.prepareMaterials(root, DEFAULT_CONFIG, quiet, quiet), /404/)
  assert.equal(active, 0)
  assert.equal(max, 4)
})

test('本地小型归档首次解压和离线复用结果一致', async t => {
  if (process.platform !== 'win32') return t.skip('Windows 运行时布局')
  const root = await fixture(t)
  const files = ['node/node.exe', 'package/bin/pnpm.mjs', 'python.exe', 'python313._pth']
  for (const file of files) {
    await fs.mkdir(require('node:path').dirname(join(root, file)), { recursive: true })
    await fs.writeFile(join(root, file), file)
  }
  const tar = join(root, 'fixture.tar')
  await materials.archiveTree(root, tar, ...files)
  const data = await fs.readFile(tar)
  const fetch = t.mock.method(global, 'fetch', async () => new Response(data))
  for (const pass of ['first', 'second']) {
    const dir = join(root, pass)
    await materials.prepareMaterials(dir, DEFAULT_CONFIG, quiet, quiet)
    const deps = join(dir, 'resources/primary-runtime/dependencies')
    assert.equal(await fs.readFile(join(deps, 'node/bin/node.exe'), 'utf8'), 'node/node.exe')
    assert.match(await fs.readFile(join(deps, 'node/bin/pnpm.cmd'), 'utf8'), /pnpm.mjs/)
    assert.match(await fs.readFile(join(deps, 'python/python313._pth'), 'utf8'), /site-packages/)
    assert.equal(fetch.mock.callCount(), 4)
  }
})

test('预构建命中后重新生成卸载清单，走正式 NSIS 并保存产物', async t => {
  if (process.env.WIN_CSC_LINK || process.env.CSC_LINK) return t.skip('签名时禁用复用')
  const root = await fixture(t)
  const dir = join(root, 'stage')
  await fs.cp(join(__dirname, '../templates/app'), dir, { recursive: true })
  await fs.mkdir(join(dir, '_download'))
  await fs.mkdir(join(dir, 'resources/primary-runtime'), { recursive: true })
  await materials.writeRuntimeManifest(dir, DEFAULT_CONFIG)
  await fs.writeFile(join(dir, 'app-config.json'), '{}')
  const app = join(root, 'app')
  await fs.mkdir(app)
  await fs.writeFile(join(app, 'sample.txt'), 'original')
  await cache.publish(await snapshotId(dir, 'deps'), f => materials.archiveTree(app, f, '.'))
  t.mock.method(materials, 'prepareDependencies', async () => ({
    hash: 'deps', restore() { assert.fail('预构建命中后无需解压 npm 依赖') }
  }))
  const builder = require('electron-builder')
  const descriptor = Object.getOwnPropertyDescriptor(builder, 'build')
  t.after(() => Object.defineProperty(builder, 'build', descriptor))
  Object.defineProperty(builder, 'build', { configurable: true, value: async options => {
    assert.equal(options.config.compression, 'normal')
    assert.equal(options.config.nsis.differentialPackage, false)
    assert.equal(await fs.readFile(join(options.prepackaged, 'sample.txt'), 'utf8'), 'original')
    assert.match(await fs.readFile(join(dir, 'installed-files.txt'), 'utf16le'), /Fsample.txt/)
    const target = join(options.config.directories.output, 'sample.exe')
    await fs.writeFile(target, 'installer')
    return [target]
  } })
  const { buildInstaller } = require('../src/main/pack/builder')
  const [output] = await buildInstaller(dir, { ...DEFAULT_CONFIG, productVersion: '1.0.0', outputDir: root })
  assert.equal(await fs.readFile(output, 'utf8'), 'installer')
})

const docker = require('../src/main/pack/docker')

test('只有 Windows 构建方德包进入 Docker，路径按独立参数传递', () => {
  assert.equal(docker.useDocker('fangde-deb', 'win32'), true)
  assert.equal(docker.useDocker('windows-exe', 'win32'), false)
  assert.equal(docker.useDocker('fangde-deb', 'linux'), false)
  const args = docker.containerArgs('input & test', '中文 输出')
  assert.ok(args.some(arg => arg.endsWith('input & test:/input:ro')))
  assert.ok(args.some(arg => arg.endsWith('中文 输出:/output')))
  assert.ok(args.includes('linux/amd64'))
  assert.ok(args.includes('--rm'))
})

test('Docker 不可用、容器模式不符与镜像首次创建、复用', async () => {
  const ensure = run => docker.ensureImage(quiet, quiet, run)
  await assert.rejects(ensure(async () => { throw Error() }), /启动 Docker Desktop/)
  await assert.rejects(ensure(async (_, line) => line('windows')), /Linux 容器/)
  let builds = 0
  const run = async (args, line, stdin) => {
    if (args[0] === 'info') line('linux')
    if (args[0] === 'image' && !builds) throw Error()
    if (args[0] === 'build') {
      assert.match(stdin, /electron-builder@24.13.3/)
      assert.equal(args.at(-1), '-')
      builds++
    }
  }
  await ensure(run)
  await ensure(run)
  assert.equal(builds, 1)
})

test('Windows 模板生成 Linux 安装脚本，保留鉴权和插件配置', async t => {
  const dir = await fixture(t)
  const { assembleApp } = require('../src/main/pack/assemble')
  const config = { ...DEFAULT_CONFIG, packageType: 'fangde-deb', pluginTargets: 'test-one', productVersion: '1.0.1' }
  await assembleApp(dir, config, quiet, join(__dirname, '..'))
  for (const name of ['deb-preinstall.sh', 'deb-postinstall.sh']) {
    const script = await fs.readFile(join(dir, name), 'utf8')
    assert.doesNotMatch(script, /\r|__HAS_PLUGINS__/)
  }
  const actual = JSON.parse(await fs.readFile(join(dir, 'app-config.json'), 'utf8'))
  assert.equal(actual.pluginTargets, config.pluginTargets)
  assert.equal(actual.authBaseUrl, config.authBaseUrl)
})
