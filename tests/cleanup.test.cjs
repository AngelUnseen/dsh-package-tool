const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const cleanup = require('../templates/app/cleanup.cjs')

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

test('保留新增文件，按深度清理空目录，允许重复执行', async t => {
  const root = await fixture(t)
  await fs.mkdir(path.join(root, 'app/empty/nested'), { recursive: true })
  await fs.writeFile(path.join(root, 'app/user'), 'keep')
  await fs.writeFile(path.join(root, 'app/file'), 'remove')
  const manifest = 'Dapp\r\nDapp/empty\r\nDapp/empty/nested\r\nFapp/file\r\n'
  for (let i = 0; i < 2; i++) {
    const logs = []
    assert.equal(await cleanup(root, manifest, line => logs.push(line)), 0)
    assert.ok(logs.includes('Processed 4/4 (100%)'))
    assert.deepEqual(await fs.readdir(path.join(root, 'app')), ['user'])
  }
})

test('只重试被占用的文件', async t => {
  const root = await fixture(t)
  const calls = []
  t.mock.method(fs, 'unlink', async target => {
    const name = path.basename(target)
    calls.push(name)
    if (name === 'busy' && calls.filter(n => n === name).length === 1) {
      throw Object.assign(new Error(), { code: 'EBUSY' })
    }
  })
  assert.equal(await cleanup(root, 'Fbusy\r\nFok', () => {}), 0)
  assert.deepEqual(calls.sort(), ['busy', 'busy', 'ok'])
})

test('清单越界时在删除前终止', async t => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, 'file'), 'keep')
  await assert.rejects(cleanup(root, 'Ffile\r\nF../outside', () => {}), /Invalid manifest/)
  assert.deepEqual(await fs.readdir(root), ['file'])
})
