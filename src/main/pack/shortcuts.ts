import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 保留侧栏和标题栏的桌面标记，仅让快捷键插件在缺少原生桥时走完整的 Web 分支。
export async function adaptShortcuts(resources: string, log: (message: string) => void) {
  const file = join(resources, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'lib', 'client.js')
  const source = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  if (!source.includes('Desktop keyboard bridge unavailable')) return

  const platform = 'document.documentElement.dataset.platform'
  const fallback = '(window.dshDesktop?.keyboard === undefined ? undefined : ' + platform + ')'
  if (source.includes(fallback)) return
  if (source.split(platform).length !== 2) {
    throw new Error('无法识别 DSH 快捷键插件的平台检测逻辑，请检查版本兼容性')
  }
  await writeFile(file, source.replace(platform, fallback), 'utf8')
  log('已适配 DSH 快捷键插件，缺少原生键盘桥时使用 Web 快捷键')
}
