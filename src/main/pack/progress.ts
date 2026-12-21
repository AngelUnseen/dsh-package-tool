import type { PackProgress } from '../../shared/types'

// 只把明确的业务事件发到界面。内部工具输出和计时日志单独写入 pack.log。
export function packProgress(emit: (progress: PackProgress) => void) {
  const seen = new Set<string>()
  let current = 0
  function send(stage: PackProgress['stage'], message: string, reused = false) {
    if (stage < current) return
    current = stage
    emit({ stage, message, reused })
  }
  return (event: string) => {
    if (seen.has(event)) return
    seen.add(event)
    switch (event) {
      case 'docker':
        send(0, '正在检查方德打包环境…')
        break
      case 'download':
        send(0, '正在下载所需文件…')
        break
      case 'assemble':
        send(1, seen.has('download') ? '文件已准备好，正在应用你的设置…' : '已找到本地文件，正在应用你的设置…')
        break
      case 'install':
        send(1, '正在安装应用所需的组件…')
        break
      case 'electron':
        send(1, '正在组装应用…')
        break
      case 'compress':
        send(2, '正在生成安装包，请稍候…')
        break
      case 'reuse':
        send(2, '已找到相同配置的安装包，正在保存…', true)
        break
      case 'save':
        if (!seen.has('reuse')) send(2, '正在保存安装包…')
        break
    }
  }
}
