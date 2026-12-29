import type { PackProgress } from '../../shared/types'

// 只把明确的业务事件发到界面。内部工具输出和计时日志单独写入 pack.log。
export function packProgress(emit: (progress: PackProgress) => void) {
  const seen = new Set<string>()
  let current = 0
  function send(stage: PackProgress['stage'], message: string, reused = false, progressKey?: PackProgress['progressKey']) {
    if (stage < current) return
    current = stage
    emit({ stage, message, reused, progressKey })
  }
  return (event: string) => {
    const prefetch = /^prefetch:(\d+):(\d+)$/.exec(event)
    if (prefetch && !seen.has('archive')) {
      const done = Number(prefetch[1])
      const total = Number(prefetch[2])
      if (total > 0 && done <= total) send(1, `正在预读小文件 ${done}/${total}（${Math.floor(done * 100 / total)}%）`, false, 'prefetch')
      return
    }
    const size = /^(archive|compress):(\d+)$/.exec(event)
    if (size && !seen.has('save')) {
      if (size[1] === 'archive') send(1, `正在写入应用归档，已写入 ${size[2]} MB`, false, 'archive')
      else send(2, `正在压缩应用，已生成 ${size[2]} MB`, false, 'compress')
      return
    }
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
      case 'archive':
        send(1, '正在校验并写入应用归档…', false, 'archive')
        break
      case 'compress':
        send(2, '正在生成安装包，请稍候…', false, 'compress')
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
