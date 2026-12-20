import { useRef } from 'react'

const releases = [
  {
    version: '0.1.2',
    新增: '可从工具标题旁打开更新日志，查看各版本的变化。',
    优化: '安装包文件名使用应用版本，运行日志改用简明的中文提示。',
    修复: '必填项未完成时，提示会在窗口正中显示，并指出需要检查的字段。'
  },
  {
    version: '0.1.1',
    新增: '支持单独设置应用版本。安装时可选择创建桌面和开始菜单快捷方式。',
    优化: '下载完成后统一解压，卸载时并行清理文件。应用与官方客户端共用 DSH 数据目录。',
    修复: '解决托盘恢复时重复登录、安装路径显示为空和工作台菜单错位的问题。'
  },
  {
    version: '0.1.0',
    新增: '支持配置 DSH 版本、登录地址和插件，生成内网应用安装包。',
    优化: '自动保存打包配置，实时显示下载进度，并随包提供 Node.js、pnpm 和 Python。',
    修复: '解决复制大文件时因文件占用导致打包失败的问题。'
  }
]

export function Changelog() {
  const dialog = useRef<HTMLDialogElement>(null)
  return (
    <>
      <button type="button" className="history-button" aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal()
        dialog.current?.scrollTo(0, 0)
      }}>
        更新日志
      </button>
      <dialog className="history" ref={dialog} aria-labelledby="history-title">
        <header>
          <h2 id="history-title">更新日志</h2>
          <button type="button" aria-label="关闭更新日志" onClick={() => dialog.current?.close()}>×</button>
        </header>
        {releases.map(release => (
          <article key={release.version}>
            <h3>{release.version}</h3>
            {(['新增', '优化', '修复'] as const).map(label => (
              <div key={label}>
                <h4>{label}</h4>
                <p>{release[label]}</p>
              </div>
            ))}
          </article>
        ))}
      </dialog>
    </>
  )
}
