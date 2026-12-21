import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 工作台离线壳通过 preload 暴露 dshDesktop 快捷键桥（keyboard + shortcuts），
// 让 Web 端以 desktop 分支运行，从而能通过命令级 IPC（settings.open 等）打开设置面板。
// 但壳不转发物理按键：原生 desktop 在 Windows/macOS 会把 native 置 true、只把按键上报主进程，
// 若照搬会让没有转发逻辑的离线壳所有物理快捷键失效。这里把 native 判断改恒为 false，
// 让物理键继续由 Web 分支自己 dispatch，同时保留 native keyboard 桥处理菜单命令。
export async function adaptShortcuts(resources: string, log: (message: string) => void) {
  const file = join(resources, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'lib', 'client.js')
  const source = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  if (!source.includes('Desktop keyboard bridge unavailable')) return

  let next = source
  let changed = false

  // ① 平台检测：桥不存在时降级为 undefined 走 Web 分支（保留旧容错）；桥存在时走 desktop。
  const platform = 'document.documentElement.dataset.platform'
  const fallback = '(window.dshDesktop?.keyboard === undefined ? undefined : ' + platform + ')'
  if (!next.includes(fallback)) {
    if (next.split(platform).length !== 2) {
      throw new Error('无法识别 DSH 快捷键插件的平台检测逻辑，请检查版本兼容性')
    }
    next = next.replace(platform, fallback)
    changed = true
  }

  // ② 物理键 native 判断改恒 false：菜单命令仍走桌面桥，物理键保留 Web 分支。
  const nativeExpr = 'keyboard!==void 0&&(this.platform===`macos`||this.platform===`windows`)'
  const patchedForms = ['this.fixedInput(input)},false)', 'fixed, false)', 'fixed,false)']
  if (next.includes(nativeExpr)) {
    next = next.replace(nativeExpr, 'false')
    changed = true
  } else if (!patchedForms.some(form => next.includes(form))) {
    throw new Error('无法识别 DSH 快捷键插件的 native 键盘判断，请检查版本兼容性')
  }

  if (changed) {
    await writeFile(file, next, 'utf8')
    log('已适配 DSH 快捷键插件：菜单命令走桌面桥，物理键保留 Web 分支')
  }
}
