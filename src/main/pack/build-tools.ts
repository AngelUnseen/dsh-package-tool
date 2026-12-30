import { createRequire } from 'node:module'
import { timed } from './cache'
import type { LogFn } from './materials'

export const electronVersion = '44.11.5'

// app-builder 下载失败即退出且不重试。网络抖动导致的 EOF 由外层重试兜底。
const downloadAttempts = 3

async function retryDownload(name: string, run: () => Promise<unknown>, log: LogFn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= downloadAttempts) throw error
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200)
      log(`准备 ${name} 失败，稍后重试（${attempt}/${downloadAttempts - 1}）：${reason}`)
      await new Promise(resolve => setTimeout(resolve, 3000 * attempt))
    }
  }
}

// 与 electron-builder 24.13.3 使用相同的下载器、缓存目录及 NSIS 校验值。
export async function prepareBuildTools(windows: boolean, electron: boolean, log: LogFn) {
  const load = createRequire(require.resolve('electron-builder'))
  const { executeAppBuilder } = load('builder-util')
  const { getBinFromUrl } = load('app-builder-lib/out/binDownload')
  const jobs: Promise<unknown>[] = []
  function start(name: string, run: () => Promise<unknown>) {
    jobs.push(timed(log, '准备 ' + name, () => retryDownload(name, run, log)))
  }
  if (electron) {
    const options = { version: electronVersion, platform: windows ? 'win32' : 'linux', arch: 'x64' }
    start('Electron', () => executeAppBuilder(['download-electron', '--configuration', JSON.stringify([options])]))
  }
  if (windows) {
    if (!process.env.ELECTRON_BUILDER_NSIS_DIR) {
      start('NSIS', () => getBinFromUrl('nsis', '3.0.4.1',
        'VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q=='))
    }
    start('NSIS Resources', () => getBinFromUrl('nsis-resources', '3.4.1',
      'Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q=='))
  } else if (!process.env.USE_SYSTEM_FPM) {
    // app-builder 按主机架构选择 FPM 版本，并使用内置的下载地址和摘要。
    start('FPM', () => executeAppBuilder(['download-artifact', '--name', 'fpm']))
  }
  const results = await Promise.allSettled(jobs)
  for (const result of results) if (result.status === 'rejected') throw result.reason
}
