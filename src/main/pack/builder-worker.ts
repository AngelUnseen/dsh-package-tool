import type { PackConfig } from '../../shared/types'
import { buildInstaller } from './builder'

// 仅在构建子进程中将 app.asar 当作普通文件读写。
process.noAsar = true
process.once('message', async ({ stagingDir, config }: { stagingDir: string; config: PackConfig }) => {
  try {
    const outputs = await buildInstaller(stagingDir, config, (message) => process.send?.({ message }))
    process.send?.({ outputs })
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  } finally {
    process.disconnect?.()
  }
})
