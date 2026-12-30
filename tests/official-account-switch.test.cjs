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

test('隐藏官方登录打包开关默认开启', () => {
  assert.equal(DEFAULT_CONFIG.hideOfficialAccount, true)
})

test('打包开关写入 app-config.json', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'official-account-switch-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const config = { ...DEFAULT_CONFIG, productVersion: '1.0.0' }
  const readConfig = async () => JSON.parse(await fs.readFile(path.join(dir, 'app-config.json'), 'utf8'))

  await assembleApp(dir, { ...config, hideOfficialAccount: true }, () => {}, root)
  let appConfig = await readConfig()
  assert.equal(appConfig.hideOfficialAccount, true)
  assert.equal(appConfig.authPaths.me, '/api/v1/auth/me')
  assert.match(await fs.readFile(path.join(dir, 'no-official-account.yml'), 'utf8'), /- id: deepseek-account/)

  await assembleApp(dir, { ...config, hideOfficialAccount: false }, () => {}, root)
  appConfig = await readConfig()
  assert.equal(appConfig.hideOfficialAccount, false)
})

test('壳层按打包开关以 --patch 注入禁用补丁', async () => {
  const source = await fs.readFile(path.join(root, 'templates/app/main.js'), 'utf8')
  // 旧配置没有该字段时按隐藏处理，保持内网应用不出现官方登录入口。
  assert.match(source, /const hideOfficialAccount = config\.hideOfficialAccount !== false/)
  assert.match(source, /const args = \['--profile', config\.profile\]\s+const accountPatch = officialAccountPatchPath\(\)\s+if \(accountPatch\) args\.push\('--patch', accountPatch\)\s+args\.push\('--no-open'/)
  assert.match(source, /officialAccountPatchPath\(\)/)

  const patch = await fs.readFile(path.join(root, 'templates/app/no-official-account.yml'), 'utf8')
  for (const id of ['deepseek-account', 'llm-deepseek-account', 'ui-settings-account', 'ui-account-notifications']) {
    assert.match(patch, new RegExp(`- id: ${id}\\r?\\n  disabled: true`))
  }
})

test('补丁文件纳入应用归档与缓存摘要', async () => {
  const source = await fs.readFile(path.join(root, 'src/main/pack/builder.ts'), 'utf8')
  assert.equal(source.split("'no-official-account.yml'").length - 1, 2)
})
