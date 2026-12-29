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
const releases = require('../src/shared/releases')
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
  for (const file of ['app-config.json', 'main.js', 'workspace-picker.cjs', 'about.html', 'about-preload.js', 'gate.css', 'update-launcher.ps1', '_download/dsh.tgz']) {
    const before = await id()
    await fs.appendFile(join(dir, file), 'changed')
    assert.notEqual(await id(), before)
  }
})

test('模板应用的本地 require 模块都进入打包白名单与缓存键', async () => {
  const appDir = join(__dirname, '../templates/app')
  const nodeFs = require('node:fs')
  const builderSrc = nodeFs.readFileSync(join(__dirname, '../src/main/pack/builder.ts'), 'utf8')
  const seen = new Set()
  const queue = ['main.js']
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    // app-config.json 等由打包时生成，不在模板目录，无需继续递归。
    const source = join(appDir, name)
    if (!nodeFs.existsSync(source)) continue
    const code = nodeFs.readFileSync(source, 'utf8')
    for (const match of code.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) queue.push(match[1])
    // 由 spawn/子进程入口直接按 __dirname 拼出的模板文件（不经过 require）；无扩展名的是目录（如 dsh/），跳过。
    for (const match of code.matchAll(/(?:path\.join|resolve)\(__dirname,\s*['"]([^'"]+)['"]\)/g)) {
      if (/\.\w+$/.test(match[1])) queue.push(match[1])
    }
  }
  assert.ok(seen.size >= 5, '应解析出 main.js 的本地依赖链')
  for (const name of seen) {
    assert.ok(builderSrc.includes(`'${name}'`), `${name} 未加入 builder.ts 的 files 白名单或 snapshotId 输入`)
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
  const expected = 4 + releases.targetWheels(releases.DEFAULT_RELEASE, 'windows-exe').length
  assert.equal(max, expected)
})

test('本地小型归档首次解压和离线复用结果一致', async t => {
  if (process.platform !== 'win32') return t.skip('Windows 运行时布局')
  const root = await fixture(t)
  // 归档布局对齐官方：顶层 python/ 目录，Node 与 pnpm 各带一层待剥离目录。
  const files = ['node/node.exe', 'package/bin/pnpm.mjs', 'python/python.exe']
  for (const file of files) {
    await fs.mkdir(require('node:path').dirname(join(root, file)), { recursive: true })
    await fs.writeFile(join(root, file), file)
  }
  const tar = join(root, 'fixture.tar')
  await materials.archiveTree(root, tar, ...files)
  const data = await fs.readFile(tar)
  const hash = require('node:crypto').createHash('sha256').update(data).digest('hex')
  // 用夹具覆盖官方物料：Python 摘要按夹具计算、wheel 清单置空，避免下载真实预装库。
  const base = releases.DEFAULT_RELEASE
  const testRelease = {
    ...base,
    targets: {
      'windows-exe': { ...base.targets['windows-exe'], wheels: [], pythonSha256: hash },
      'fangde-deb': { ...base.targets['fangde-deb'], wheels: [], pythonSha256: hash }
    },
    commonWheels: []
  }
  t.mock.method(releases, 'getRelease', () => testRelease)
  // 卡住 Python 下载，只有 Node.js 解压完成后才放行，防止退回全量下载屏障。
  let releasePython
  const waiting = new Promise(resolve => { releasePython = resolve })
  const fetch = t.mock.method(global, 'fetch', async url => {
    if (String(url).includes('cpython-')) {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Node.js 解压未提前开始')), 5000)
        waiting.then(() => { clearTimeout(timeout); resolve() })
      })
    }
    return new Response(data)
  })
  for (const pass of ['first', 'second']) {
    const dir = join(root, pass)
    await materials.prepareMaterials(dir, DEFAULT_CONFIG, message => {
      if (message.startsWith('完成 解压 Node.js')) releasePython()
    }, quiet)
    const deps = join(dir, 'resources/primary-runtime/dependencies')
    assert.equal(await fs.readFile(join(deps, 'node/bin/node.exe'), 'utf8'), 'node/node.exe')
    assert.match(await fs.readFile(join(deps, 'node/bin/pnpm.cmd'), 'utf8'), /pnpm.mjs/)
    assert.equal(await fs.readFile(join(deps, 'python/python.exe'), 'utf8'), 'python/python.exe')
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
  await fs.writeFile(join(dir, 'plugin-targets.txt'), '')
  const tools = t.mock.method(require('../src/main/pack/build-tools'), 'prepareBuildTools', async () => {})
  const app = join(root, 'app')
  await fs.mkdir(app)
  await fs.writeFile(join(app, 'sample.txt'), 'original')
  await cache.publish(await snapshotId(dir, 'deps'), f => materials.archiveTree(app, f, '.'))
  t.mock.method(materials, 'prepareDependencies', async () => ({
    hash: 'deps', restore() { assert.fail('预构建命中后无需解压 npm 依赖') }
  }))
  const builder = require('electron-builder')
  const previousLevel = process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
  let expectedLevel = previousLevel || '5'
  const descriptor = Object.getOwnPropertyDescriptor(builder, 'build')
  t.after(() => Object.defineProperty(builder, 'build', descriptor))
  Object.defineProperty(builder, 'build', { configurable: true, value: async options => {
    assert.equal(options.config.compression, 'normal')
    assert.equal(process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL, expectedLevel)
    assert.equal(options.config.nsis.differentialPackage, false)
    assert.equal(await fs.readFile(join(options.prepackaged, 'sample.txt'), 'utf8'), 'original')
    assert.match(await fs.readFile(join(dir, 'installed-files.txt'), 'utf16le'), /Fsample.txt/)
    const target = join(options.config.directories.output, 'sample.exe')
    await fs.writeFile(target, 'installer')
    return [target]
  } })
  const { buildInstaller } = require('../src/main/pack/builder')
  const config = { ...DEFAULT_CONFIG, productVersion: '1.0.0', outputDir: root }
  const [output] = await buildInstaller(dir, config)
  assert.equal(await fs.readFile(output, 'utf8'), 'installer')
  assert.equal(tools.mock.calls[0].arguments[1], false)
  const [other] = await buildInstaller(dir, { ...config, outputDir: join(root, 'second') })
  assert.equal(await fs.readFile(other, 'utf8'), 'installer')
  assert.equal(tools.mock.callCount(), 1)
  await fs.appendFile(join(dir, 'cleanup.cjs'), '// updated')
  await buildInstaller(dir, config)
  assert.equal(tools.mock.callCount(), 2)
  assert.equal(await fs.readFile(output, 'utf8'), 'installer')
  expectedLevel = '1'
  await buildInstaller(dir, { ...config, compressionMode: 'fast' })
  assert.equal(tools.mock.callCount(), 3)
  assert.equal(process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL, previousLevel)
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
  for (const name of ['deb-preinstall.sh', 'deb-postinstall.sh', 'deb-postremove.sh']) {
    const script = await fs.readFile(join(dir, name), 'utf8')
    assert.doesNotMatch(script, /\r|__HAS_PLUGINS__/)
  }
  const actual = JSON.parse(await fs.readFile(join(dir, 'app-config.json'), 'utf8'))
  assert.equal(actual.pluginTargets, config.pluginTargets)
  assert.equal(actual.authBaseUrl, config.authBaseUrl)
})

test('方德压缩模式、安装脚本和依赖影响成品缓存，输出路径不影响', async t => {
  const root = await fixture(t)
  const { installerCacheId } = require('../src/main/pack/builder')
  await fs.cp(join(__dirname, '../templates/app'), root, { recursive: true })
  const config = { ...DEFAULT_CONFIG, packageType: 'fangde-deb' }
  const id = (overrides = {}, app = 'app') => installerCacheId(root, { ...config, ...overrides }, app)
  const base = await id()
  assert.equal(await id({ outputDir: 'another' }), base)
  assert.notEqual(await id({ compressionMode: 'fast' }), base)
  assert.notEqual(await id({ authBaseUrl: 'https://example.test' }), base)
  assert.notEqual(await id({}, 'updated'), base)
  await fs.appendFile(join(root, 'deb-postinstall.sh'), '# updated')
  assert.notEqual(await id(), base)
})

test('缓存按类别统计和清理，忽略未知选项并保留其他文件', async t => {
  const { inventory } = require('../src/main/pack/cache-inventory')
  const dir = await fixture(t)
  const root = join(dir, 'cache')
  const data = { 'Node.js': 'PKdata', 'DSH 依赖': 'node_modules/test', '最终安装包': '!<arch>\ninstaller' }
  for (const [name, value] of Object.entries(data)) {
    await cache.publish(name, file => fs.writeFile(file, value))
  }
  const output = join(root, 'saved.exe')
  await fs.writeFile(output, 'MZ')
  const inspect = async (...ids) => {
    const report = await inventory(ids, false, root, dir)
    assert.deepEqual(report.warnings, [])
    return Object.fromEntries(report.items.map(item => [item.id, item.bytes]))
  }
  const before = await inspect()
  assert.equal(before['local:materials'], 64 + data['Node.js'].length)
  assert.equal(before['local:deps'], 64 + data['DSH 依赖'].length)
  assert.equal(before['local:installer'], 64 + data['最终安装包'].length)
  assert.deepEqual(await inspect(output, 'docker:installer', 'local:../'), before)
  assert.deepEqual(await inspect('local:installer'), { ...before, 'local:installer': 0 })
  assert.equal(await cache.lookup('最终安装包', quiet), undefined)
  assert.ok(await cache.lookup('DSH 依赖', quiet))
  assert.equal(await fs.readFile(output, 'utf8'), 'MZ')
})

test('界面动态合并并行下载，隐藏技术事件，忽略迟到的上阶段通知', () => {
  const { packProgress } = require('../src/main/pack/progress')
  const updates = []
  const phase = packProgress(event => updates.push(event))
  for (const event of ['docker', 'materials', 'download', 'download', 'extract-runtime', 'assemble',
    'dependencies', 'install', 'electron', 'manifest', 'compress', 'compress', 'save']) phase(event)
  assert.deepEqual(updates.map(event => event.stage), [0, 0, 1, 1, 1, 2, 2])
  assert.equal(updates.filter(event => event.message.includes('下载')).length, 1)
  assert.doesNotMatch(JSON.stringify(updates), /ASAR|npm|electron-builder|manifest/)
  const late = []
  const notify = packProgress(event => late.push(event))
  for (const event of ['assemble', 'reuse', 'install', 'save']) notify(event)
  assert.deepEqual(late.map(event => event.stage), [1, 2])
  assert.equal(late[1].reused, true)
  assert.match(late[1].message, /已有|相同/)
})

const { planEviction, pruneCache, withCacheMaintenance } = require('../src/main/pack/cache-inventory')

async function cachedSample(id, content, age) {
  const file = await cache.publish(id, f => fs.writeFile(f, content))
  const meta = join(cache.cacheRoot(), cache.key(id) + '.sha256')
  const when = new Date(Date.now() - age * 60000)
  await fs.utimes(meta, when, when)
  return { file, meta }
}

test('旧缓存按校验命中时间保留应用、依赖各一份和两份安装包，下载物料保留', async t => {
  await fixture(t)
  const tar = Buffer.alloc(512)
  tar.write('ustar', 257)
  const old = await cachedSample('app-old', tar, 10)
  const recent = await cachedSample('app-new', tar, 1)
  const dep = await cachedSample('dep-old', 'node_modules/a', 10)
  await cachedSample('dep-new', 'node_modules/b', 1)
  await cachedSample('win-old', 'MZolder', 9)
  await cachedSample('win', 'MZnew', 4)
  await cachedSample('linux', '!<arch>\nnew', 2)
  await cachedSample('python', 'PKexample', 12)
  await cache.lookup('app-old', quiet)
  const plan = await planEviction()
  assert.deepEqual(plan.remove.map(item => item.kind).sort(), ['app', 'deps', 'installer'])
  assert.equal(await withCacheMaintenance(quiet, async () => 'output'), 'output')
  for (const pair of [recent, dep]) {
    await assert.rejects(fs.access(pair.file))
    await assert.rejects(fs.access(pair.meta))
  }
  assert.equal(await cache.lookup('app-old', quiet), old.file)
  assert.equal(await cache.lookup('win-old', quiet), undefined)
  for (const id of ['win', 'linux', 'dep-new', 'python']) assert.ok(await cache.lookup(id, quiet))
  assert.equal((await planEviction()).remove.length, 0)
})

test('总量限制包含元数据，跨类别按最久未用顺序淘汰，保留输出与未知文件', async t => {
  await fixture(t)
  const root = cache.cacheRoot()
  await cachedSample('node', 'zip', 4)
  await cachedSample('installer', 'MZ', 3)
  await cachedSample('deps', 'node_modules/x', 2)
  const output = join(root, 'dsh-saved.exe')
  await fs.writeFile(output, 'MZ')
  const invalid = await cachedSample('bad', 'MZbad', 10)
  await fs.writeFile(invalid.meta, 'broken')
  const limit = 64 + 'node_modules/x'.length
  const { remove, remaining } = await planEviction(root, limit)
  assert.equal(remaining, limit)
  assert.deepEqual(remove.map(entry => entry.kind), ['materials', 'installer'])
  await pruneCache(quiet, root, limit)
  assert.ok(await cache.lookup('deps', quiet))
  assert.equal(await fs.readFile(output, 'utf8'), 'MZ')
  assert.equal(await fs.readFile(invalid.file, 'utf8'), 'MZbad')
  assert.equal(await fs.readFile(invalid.meta, 'utf8'), 'broken')
})

test('同一键的旧数据淘汰后仍能读取最新内容', async t => {
  await fixture(t)
  const first = await cachedSample('same', 'one', 3)
  const last = await cachedSample('same', 'two', 1)
  await pruneCache(quiet)
  await assert.rejects(fs.access(first.file))
  assert.equal(await cache.lookup('same', quiet), last.file)
})

test('打包失败和其他任务运行中不清理，最后成功的任务完成回收', async t => {
  await fixture(t)
  const old = await cachedSample('dep1', 'node_modules/a', 10)
  await cachedSample('dep2', 'node_modules/b', 2)
  await assert.rejects(withCacheMaintenance(quiet, async () => { throw new Error('failed') }), /failed/)
  await fs.access(old.file)
  await withCacheMaintenance(quiet, async () => {
    await withCacheMaintenance(quiet, async () => {})
    await fs.access(old.file)
  })
  await assert.rejects(fs.access(old.file))
  assert.equal((await fs.readdir(cache.cacheRoot())).some(n => n.startsWith('.pack-')), false)
})
