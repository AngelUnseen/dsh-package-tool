// 从卸载器的临时目录运行。只处理内嵌清单，不递归删除用户新增文件。
const fs = require('node:fs/promises')
const path = require('node:path')

async function cleanup(root) {
  const manifest = await fs.readFile(path.join(__dirname, 'files.txt'), 'utf16le')
  const files = []
  const dirs = []
  for (const line of manifest.split('\r\n')) {
    if (!line) continue
    const target = path.resolve(root, line.slice(1))
    if (!target.startsWith(root + path.sep)) throw new Error('Invalid installation path')
    if (line[0] === 'D') dirs.push(target)
    else files.push(target)
  }
  // 限制并发请求数量，文件删除完后按深度从下往上删除空目录。
  async function remove(list, operation) {
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (list.length) {
        try {
          await operation(list.pop())
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') process.exitCode = 1
        }
      }
    }))
  }
  await remove(files, fs.unlink)
  const levels = []
  for (const dir of dirs) (levels[dir.split(path.sep).length] ??= []).push(dir)
  for (const level of levels.reverse()) if (level) await remove(level, fs.rmdir)
}

cleanup(path.resolve(process.argv[2])).catch(() => { process.exitCode = 1 })
