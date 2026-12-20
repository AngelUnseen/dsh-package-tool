const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const fs = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { adaptShortcuts } = require('../src/main/pack/shortcuts.ts')

const preload = readFileSync(require.resolve('../templates/app/workspace-preload.js'), 'utf8')

for (const platform of ['win32', 'linux']) test(platform + ' 保留桌面布局和标题栏', () => {
  const styles = new Map()
  const root = { dataset: {}, style: { setProperty: styles.set.bind(styles) } }
  vm.runInNewContext(preload, {
    require: () => ({ ipcRenderer: { on() {} } }),
    process: { platform },
    document: { documentElement: root },
    window: { addEventListener() {} }
  })

  assert.equal(root.dataset.platform, platform)
  assert.equal(root.dataset.windowsTitlebar, '')
  assert.equal(styles.get('--dsh-windows-titlebar-height'), '40px')
})

test('仅在缺少原生桥时回退到 Web 快捷键，重复适配不改变结果', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-shortcuts-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const lib = join(dir, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'lib')
  await fs.mkdir(lib, { recursive: true })
  const file = join(lib, 'client.js')
  await fs.writeFile(file, `
    const desktop = document.documentElement.dataset.platform
    if (desktop !== undefined && !window.dshDesktop?.keyboard)
      throw new Error('Desktop keyboard bridge unavailable')
    desktop === undefined ? 'web' : 'desktop'
  `)
  await adaptShortcuts(dir, () => {})
  const code = await fs.readFile(file, 'utf8')
  await adaptShortcuts(dir, () => {})
  assert.equal(await fs.readFile(file, 'utf8'), code)
  for (const platform of ['linux', 'win32']) {
    const document = { documentElement: { dataset: { platform } } }
    assert.equal(vm.runInNewContext(code, { document, window: {} }), 'web')
    assert.equal(document.documentElement.dataset.platform, platform)
    const window = { dshDesktop: { keyboard: {} } }
    assert.equal(vm.runInNewContext(code, { document, window }), 'desktop')
  }
})
