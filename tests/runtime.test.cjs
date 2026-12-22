const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

// runtime.cjs 顶部依赖同目录的 app-config.json，沿用复制模板到临时目录的加载方式。
async function loadRuntime(t, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-targets-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.copyFile(path.join(__dirname, '../templates/app/runtime.cjs'), path.join(root, 'runtime.cjs'))
  await fs.writeFile(path.join(root, 'app-config.json'), JSON.stringify(config))
  const create = require(path.join(root, 'runtime.cjs'))
  return { create, root }
}

async function loadInTemp(t) {
  return (await loadRuntime(t)).create.parsePluginTargets
}

test('运行时仓库覆盖大小写混合的本机配置，npm 和 pnpm 共用私有文件', async t => {
  const npmRegistry = 'http://localhost:8080/npm/'
  const { create, root } = await loadRuntime(t, { npmRegistry })
  const env = create(root, root, () => {}).childEnv({
    NPM_CONFIG_REGISTRY: 'https://old.invalid/',
    Pnpm_Config_UserConfig: 'old',
    'npm_config_@team:registry': 'https://old.invalid/'
  })
  assert.equal(env.NPM_CONFIG_REGISTRY, undefined)
  assert.equal(env.Pnpm_Config_UserConfig, undefined)
  assert.equal(env['npm_config_@team:registry'], undefined)
  assert.equal(env.npm_config_registry, npmRegistry)
  assert.equal(env.pnpm_config_registry, npmRegistry)
  assert.equal(env.npm_config_userconfig, env.pnpm_config_npmrc_auth_file)
  assert.equal(await fs.readFile(env.npm_config_userconfig, 'utf8'), 'registry=' + npmRegistry + '\n')
})

test('旧配置与留空均沿用本机仓库', async t => {
  for (const config of [{}, { npmRegistry: ' ' }]) {
    const { create, root } = await loadRuntime(t, config)
    const env = create(root, root, () => {}).childEnv({ npm_config_registry: 'local', pnpm_config_registry: 'local' })
    assert.equal(env.npm_config_registry, 'local')
    assert.equal(env.pnpm_config_registry, 'local')
    await assert.rejects(fs.stat(path.join(root, 'npm')), { code: 'ENOENT' })
  }
})

test('指定仓库的插件不影响默认仓库的其他插件', async t => {
  const { create } = await loadRuntime(t)
  const targets = 'a,b --registry https://other/,c'
  assert.deepEqual(create.pluginBatches(targets, 'https://default/'), [
    { packages: ['a', 'c'], registryFlags: ['--registry=https://default/'] },
    { packages: ['b'], registryFlags: ['--registry=https://other/'] }
  ])
  assert.deepEqual(create.pluginBatches(targets, ''), [create.parsePluginTargets(targets)])
})

test('插件目标拆分为包名与独立 registry 参数', async t => {
  const parsePluginTargets = await loadInTemp(t)
  const url = 'http://scbank-npm.pkg.coding.bk.cloud.scbdev.cn/eff884/proxy'
  assert.deepEqual(
    parsePluginTargets(`dsh-mcp-connector@0.2.131 --registry ${url}`),
    { packages: ['dsh-mcp-connector@0.2.131'], registryFlags: [`--registry=${url}`] }
  )
  assert.deepEqual(
    parsePluginTargets(`dsh-mcp-connector@0.2.131 --registry=${url}`),
    { packages: ['dsh-mcp-connector@0.2.131'], registryFlags: [`--registry=${url}`] }
  )
})

test('registry 可选，多个目标去重，逗号与换行均可分隔', async t => {
  const parsePluginTargets = await loadInTemp(t)
  const url = 'http://scbank-npm.pkg.coding.bk.cloud.scbdev.cn/eff884/proxy'
  assert.deepEqual(parsePluginTargets('dsh-mcp-connector@0.2.131'), {
    packages: ['dsh-mcp-connector@0.2.131'], registryFlags: []
  })
  assert.deepEqual(
    parsePluginTargets(`a@1, b@2 --registry=${url}\nc@3 --registry ${url}`),
    { packages: ['a@1', 'b@2', 'c@3'], registryFlags: [`--registry=${url}`] }
  )
})

test('registry 取值支持引号，单独成行的选项不混入包名', async t => {
  const parsePluginTargets = await loadInTemp(t)
  assert.deepEqual(
    parsePluginTargets(`a@1 --registry "http://r.example/proxy"`),
    { packages: ['a@1'], registryFlags: ['--registry=http://r.example/proxy'] }
  )
  assert.deepEqual(parsePluginTargets('  ,  '), { packages: [], registryFlags: [] })
})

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
