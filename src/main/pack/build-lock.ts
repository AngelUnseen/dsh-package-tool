import { createServer } from 'node:net'
import { cacheRoot, key } from './cache'

export const busyMessage = '已有 Windows 打包任务在运行，请等待完成后再试。'

// 同一用户下桌面端与命令行共享命名管道。进程崩溃时由系统回收，无残留锁文件。
export async function withWindowsBuildLock<T>(work: () => Promise<T>) {
  if (process.platform !== 'win32') return work()
  const pipe = '\\\\.\\pipe\\dsh-package-' + key(cacheRoot().toLowerCase()).slice(0, 24)
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'EADDRINUSE' ? new Error(busyMessage) : error))
    server.listen(pipe, resolve)
  })
  try {
    return await work()
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
