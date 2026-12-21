import type { PackConfig } from '../../shared/types'
import { buildInstaller } from './builder'
import { ChildProcess } from 'node:child_process'

// electron-builder 内部的 app-builder、7za、makensis 也需要隐藏控制台。
// 仅在独立构建进程中覆盖 Node 的底层 spawn 选项。
if (process.platform === 'win32') {
  const prototype = ChildProcess.prototype as ChildProcess & {
    spawn(options: { windowsHide?: boolean }): number
  }
  const spawn = prototype.spawn
  prototype.spawn = function (options) {
    options.windowsHide = true
    return spawn.call(this, options)
  }
}

// 仅在构建子进程中将 app.asar 当作普通文件读写。
process.noAsar = true
process.once('message', async ({ stagingDir, config }: { stagingDir: string; config: PackConfig }) => {
  try {
    const outputs = await buildInstaller(stagingDir, config, (message) => process.send?.({ message }),
      (phase) => process.send?.({ phase }))
    process.send?.({ outputs })
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  } finally {
    process.disconnect?.()
  }
})
