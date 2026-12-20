// 从卸载器临时目录运行。清单外文件和非空目录始终保留。
const fs = require('node:fs/promises')
const path = require('node:path')
const { appendFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')

async function cleanup(root, manifest, report) {
  const files = []
  const levels = new Map()
  const deferred = []
  const node = path.join(root, 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe')
  for (const line of manifest.split('\r\n')) {
    if (!line) continue
    const target = path.resolve(root, line.slice(1))
    if (!/^[DF]/.test(line) || !target.startsWith(root + path.sep)) throw new Error('Invalid manifest')
    if (line[0] === 'D') {
      const depth = target.split(path.sep).length
      if (!levels.has(depth)) levels.set(depth, [])
      levels.get(depth).push(target)
    } else if (target === node) deferred.push(target)
    else files.push(target)
  }

  const total = files.length + deferred.length + [...levels.values()].reduce((sum, list) => sum + list.length, 0)
  let completed = 0
  let failed = 0
  let lastUpdate = Date.now()
  report('Entries: ' + total)
  async function remove(list, operation) {
    const waits = [0, 250, 750, 1500]
    for (const wait of waits) {
      if (!list.length) return
      if (wait) {
        report('Retry: ' + list.length)
        await delay(wait)
      }
      const retry = []
      await Promise.all(Array.from({ length: Math.min(16, list.length) }, async () => {
        while (list.length) {
          const target = list.pop()
          try {
            await operation(target)
          } catch (error) {
            if (error.code !== 'ENOENT' && !(operation === fs.rmdir && error.code === 'ENOTEMPTY')) {
              if (wait !== waits.at(-1)) {
                retry.push(target)
                continue
              }
              failed++
              report('Failed ' + error.code + ' ' + path.relative(root, target), true)
            }
          }
          completed++
          if (Date.now() - lastUpdate >= 500 || completed === total) {
            report('Processed ' + completed + '/' + total + ' (' + Math.floor(completed * 100 / total) + '%)')
            lastUpdate = Date.now()
          }
        }
      }))
      list = retry
    }
  }
  await remove(files, fs.unlink)
  // 文件仍被占用时保留运行时，下一次卸载仍能并行清理。
  if (!failed) {
    await remove(deferred, fs.unlink)
    for (const depth of [...levels.keys()].sort((a, b) => b - a)) await remove(levels.get(depth), fs.rmdir)
  }
  report('Processed ' + completed + '/' + total + ', failed: ' + failed)
  return failed
}

if (require.main === module) {
  const started = Date.now()
  const report = (message, logOnly = false) => {
    const line = '+' + (Date.now() - started) + 'ms ' + message
    if (!logOnly) console.log(line)
    appendFileSync(process.argv[3], line + '\r\n')
  }
  async function run() {
    report(new Date().toISOString() + ' cleanup')
    const manifest = await fs.readFile(path.join(__dirname, 'files.txt'), 'utf16le')
    if (await cleanup(path.resolve(process.argv[2]), manifest, report)) process.exitCode = 2
  }
  run().catch(error => {
    process.exitCode = 1
    report(String(error))
  })
}
module.exports = cleanup
