const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const ts = require('typescript')
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(
  require('node:fs').readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText, file)
const { prefetchSmallFiles, withAsarPrefetch } = require('../src/main/pack/asar-prefetch')
const { withWindowsBuildLock } = require('../src/main/pack/build-lock')
const { packProgress } = require('../src/main/pack/progress')
const load = require('node:module').createRequire(require.resolve('electron-builder'))
const { AsarPackager } = load('app-builder-lib/out/asar/asarUtil')
const quiet = () => {}

async function fixture(t) {
  const src = await fs.mkdtemp(path.join(os.tmpdir(), 'asar-test-'))
  t.after(() => fs.rm(src, { recursive: true, force: true }))
  const files = []
  const metadata = new Map()
  for (const [name, data] of Object.entries({
    'package.json': '{}', '中文.js': '你好', 'raw.bin': Buffer.from([255, 0, 77]),
    'empty': '', 'large': Buffer.alloc(16385), 'native.node': 'dll'
  })) {
    const file = path.join(src, name)
    await fs.writeFile(file, data)
    files.push(file)
    metadata.set(file, await fs.stat(file))
  }
  return { src, files, metadata, transformedFiles: new Map([[0, '{"name":"test"}']]) }
}
const unpack = file => file.endsWith('.node')

test('小文件预算优先覆盖小文件，保留转换结果并跳过解包项和大文件', async t => {
  const set = await fixture(t)
  const events = []
  const [small] = await prefetchSmallFiles([set], unpack, (i,n) => events.push([i,n]), 3)
  assert.equal(set.transformedFiles.size, 1)
  assert.equal(small.transformedFiles.get(0), '{"name":"test"}')
  assert.deepEqual(small.transformedFiles.get(2), Buffer.from([255,0,77]))
  assert.equal(small.transformedFiles.size, 3)
  assert.deepEqual(events, [[0,2],[1,2],[2,2]])
  const [all] = await prefetchSmallFiles([set], unpack, quiet)
  assert.deepEqual([...all.transformedFiles.keys()].sort(), [0,1,2,3])
  await fs.appendFile(set.files[2], 'x')
  await assert.rejects(prefetchSmallFiles([set], unpack, quiet), /大小发生变化/)
})

test('实际 ASAR 和解包文件逐字节一致，异常后还原 builder 原方法', async t => {
  const set = await fixture(t)
  const original = AsarPackager.prototype.pack
  const pack = async name => {
    const dest = path.join(set.src, name)
    const packer = new AsarPackager(set.src, dest, { smartUnpack: false }, unpack)
    await packer.pack([{ ...set, destination: path.join(dest, 'app') }], { info: { cancellationToken: { cancelled: false } } })
    return Promise.all([fs.readFile(packer.outFile), fs.readFile(path.join(packer.unpackedDest, 'native.node'))])
  }
  const baseline = await pack('baseline')
  const events = []
  const result = await withAsarPrefetch(set.src, quiet, e => events.push(e), () => pack('new'))
  assert.deepEqual(result, baseline)
  assert.deepEqual(events, ['prefetch:0:3','prefetch:1:3','prefetch:2:3','prefetch:3:3','archive'])
  assert.equal(AsarPackager.prototype.pack, original)
  await assert.rejects(withAsarPrefetch(set.src, quiet, quiet, async () => { throw Error('test') }), /test/)
  assert.equal(AsarPackager.prototype.pack, original)
})

test('Windows 并发构建被拒绝，失败后可再次打包', { skip: process.platform !== 'win32' }, async t => {
  const prev = process.env.DSH_PACK_CACHE
  process.env.DSH_PACK_CACHE = require('node:crypto').randomUUID()
  t.after(() => { if (prev === undefined) delete process.env.DSH_PACK_CACHE; else process.env.DSH_PACK_CACHE = prev })
  await withWindowsBuildLock(async () => {
    await assert.rejects(withWindowsBuildLock(async () => {}), /已有 Windows 打包任务/)
  })
  await assert.rejects(withWindowsBuildLock(async () => { throw Error('test') }), /test/)
  assert.equal(await withWindowsBuildLock(async () => 1), 1)
})

test('预读进度显示文件数和百分比，归档后忽略迟到的进度', () => {
  const events = []
  const send = packProgress(progress => events.push(progress.message))
  for (const phase of ['prefetch:0:0','prefetch:25:100','archive','prefetch:99:100','compress']) send(phase)
  assert.equal(events.length, 3)
  assert.match(events[0], /25\/100（25%）/)
  assert.match(events[1], /归档/)
})

test('文件写入量按阶段更新，保存后不再显示压缩进度', () => {
  const events = []
  const send = packProgress(progress => events.push(progress))
  for (const event of ['archive','archive:88','compress','archive:99','compress:12','save','compress:17']) send(event)
  assert.deepEqual(events.map(e => e.progressKey), ['archive','archive','compress','compress',undefined])
  assert.match(events[1].message, /88 MB/)
  assert.match(events[3].message, /12 MB/)
})

test('独立 DSH 归档保留原生模块，业务文件只进入 app.asar', async t => {
  const set = await fixture(t)
  const src = path.join(set.src, 'resources/node_modules')
  const dest = path.join(set.src, 'output')
  await fs.mkdir(src, { recursive: true })
  const files = [path.join(src, 'native.node'), path.join(src, 'stable.js')]
  const metadata = new Map()
  for (const file of files) {
    await fs.writeFile(file, 'stable-only')
    metadata.set(file, await fs.stat(file))
  }
  const packer = new AsarPackager(set.src, dest, { smartUnpack: false }, file => file.endsWith('.node'))
  await withAsarPrefetch(set.src, quiet, quiet, () => packer.pack([
    { ...set, destination: path.join(dest, 'app') },
    { src, files, metadata, destination: path.join(dest, 'app/dsh/node_modules') }
  ], { info: { cancellationToken: { cancelled: false } } }), true)
  const stable = await fs.readFile(path.join(dest, 'dsh.asar'))
  assert.ok(stable.includes('stable-only'))
  assert.ok(!stable.includes('中文.js'))
  assert.ok(!(await fs.readFile(path.join(dest, 'app.asar'))).includes('stable-only'))
  assert.equal(await fs.readFile(path.join(dest, 'dsh.asar.unpacked/dsh/node_modules/native.node'), 'utf8'), 'stable-only')
})
