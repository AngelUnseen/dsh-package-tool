const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const ts = require('typescript')

// 在独立测试进程中直接加载源码，不依赖已经构建的 out。
require.extensions['.ts'] = (module, file) => {
  const source = require('node:fs').readFileSync(file, 'utf8')
  module._compile(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText, file)
}
const { assembleApp } = require('../src/main/pack/assemble')
const { DEFAULT_CONFIG } = require('../src/shared/types')

const root = path.join(__dirname, '..')

test('会话归档上报打包开关默认开启', () => {
  assert.equal(DEFAULT_CONFIG.sessionArchiveEnabled, true)
})

test('打包开关写入 app-config.json', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-switch-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const config = { ...DEFAULT_CONFIG, productVersion: '1.0.0' }
  const readConfig = async () => JSON.parse(await fs.readFile(path.join(dir, 'app-config.json'), 'utf8'))

  await assembleApp(dir, { ...config, sessionArchiveEnabled: false }, () => {}, root)
  let appConfig = await readConfig()
  assert.equal(appConfig.sessionArchiveEnabled, false)
  // 关闭上报不影响鉴权配置和归档接口路径的注入。
  assert.equal(appConfig.authPaths.me, '/api/v1/auth/me')
  assert.equal(appConfig.authPaths.sessionArchive, '/api/v1/dsh/sessions/archive')

  await assembleApp(dir, { ...config, sessionArchiveEnabled: true }, () => {}, root)
  appConfig = await readConfig()
  assert.equal(appConfig.sessionArchiveEnabled, true)
})

test('壳层按打包开关决定是否调度上报进程', async () => {
  const source = await fs.readFile(path.join(root, 'templates/app/main.js'), 'utf8')
  // 旧配置没有该字段时按开启处理，保持升级前行为。
  assert.match(source, /const sessionArchiveEnabled = config\.sessionArchiveEnabled !== false/)
  assert.match(source, /async function runSessionReporter\(\) \{\r?\n  if \(!sessionArchiveEnabled/)
  assert.match(source, /function scheduleSessionReporter\(\) \{\r?\n  if \(!sessionArchiveEnabled/)
})
