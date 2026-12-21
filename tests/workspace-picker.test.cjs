const test = require('node:test')
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { pick, serve } = require('../templates/app/workspace-picker.cjs')

async function runChild() {
  const signal = new AbortController().signal
  const listeners = process.listenerCount('message')
  assert.equal(await pick(signal), 'D:/工作区')
  assert.equal(await pick(signal), null)
  await assert.rejects(pick(AbortSignal.abort()), /aborted/)
  assert.equal(process.listenerCount('message'), listeners)
}

if (process.send && process.argv[2] === 'picker-child') {
  runChild().finally(() => process.disconnect())
} else {
  test('工作区选择器通过 IPC 返回路径、处理取消并清理监听器', async t => {
    const child = fork(__filename, ['picker-child'], { timeout: 10000 })
    t.after(() => { if (child.connected) child.kill() })
    const results = ['D:/工作区', null]
    serve(child, async () => results.shift(), console.error)
    const [code] = await once(child, 'exit')
    assert.equal(code, 0)
    assert.equal(results.length, 0)
  })
}
