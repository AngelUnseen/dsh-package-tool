const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

test('首次迁移与已迁移的 profile 均修复旧虚拟存储路径，保留自定义路径', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-'))
  const original = process.env.DSH_HOME
  t.after(async () => {
    if (original === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = original
    await fs.rm(root, { recursive: true, force: true })
  })
  process.env.DSH_HOME = path.join(root, 'shared')
  const file = path.join(root, 'runtime.cjs')
  await fs.copyFile(path.join(__dirname, '../templates/app/runtime.cjs'), file)
  await fs.writeFile(path.join(root, 'app-config.json'), '{"profile":"pmx"}')
  const previous = path.join(root, 'dsh-home', 'profiles', 'pmx')
  const modules = path.join(process.env.DSH_HOME, 'profiles', 'pmx', 'node_modules')
  const manifest = path.join(modules, '.modules.yaml')
  const source = path.join(previous, 'node_modules', '.modules.yaml')
  const state = { nodeLinker: 'hoisted', virtualStoreDir: path.join(previous, 'node_modules', '.pnpm') }
  await fs.mkdir(state.virtualStoreDir, { recursive: true })
  await fs.writeFile(path.join(previous, 'package.json'), '{}')
  await fs.writeFile(source, JSON.stringify(state))
  const { prepareProfile } = require(file)(root, root, () => {})
  const read = async file => JSON.parse(await fs.readFile(file, 'utf8'))
  for (const existing of [false, true]) {
    if (existing) await fs.copyFile(source, manifest)
    await prepareProfile()
    assert.deepEqual(await read(manifest), { ...state, virtualStoreDir: path.join(modules, '.pnpm') })
    assert.deepEqual(await read(source), state)
  }
  state.virtualStoreDir = path.join(root, 'custom')
  await fs.writeFile(manifest, JSON.stringify(state))
  await prepareProfile()
  assert.deepEqual(await read(manifest), state)
})
