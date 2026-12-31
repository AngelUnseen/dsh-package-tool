import { useRef, useState } from 'react'
import type { CacheReport } from '../../shared/types'

function size(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(bytes, 1)) / 10))
  return (bytes / 1024 ** unit).toFixed(unit ? 2 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit]
}

export function CacheDialog({ disabled }: { disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [report, setReport] = useState<CacheReport>({ items: [], warnings: [] })
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const total = report.items.reduce((sum, item) => sum + item.bytes, 0)
  const chosen = report.items.reduce((sum, item) => sum + (selected.includes(item.id) ? item.bytes : 0), 0)

  async function refresh(clear = false) {
    setBusy(true)
    setMessage(clear ? '正在清理选中的缓存…' : '正在统计缓存…')
    try {
      const next = await window.packApi.cache(clear ? selected : [])
      setReport(next)
      setSelected([])
      setMessage(clear && !next.warnings.length ? '已清理所选缓存' : '')
    } catch {
      setMessage('缓存操作未完成，请刷新后重试。')
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button type="button" className="btn btn-ghost" aria-haspopup="dialog" disabled={disabled || busy}
      onClick={() => {
        setReport({ items: [], warnings: [] })
        setSelected([])
        dialog.current?.showModal()
        void refresh()
      }}>清理缓存</button>
    <dialog ref={dialog} className="cache-dialog" aria-labelledby="cache-title"
      onCancel={event => { if (busy && selected.length) event.preventDefault() }}>
      <header>
        <h2 id="cache-title">清理缓存</h2>
        <button type="button" aria-label="关闭" disabled={busy && !!selected.length} onClick={() => dialog.current?.close()}>×</button>
      </header>
      <div className="cache-content">
        <div className="cache-total">
          {report.warnings.length ? '已统计缓存' : '缓存总大小'}
          <strong>{report.items.length ? size(total) : '—'}</strong>
          <button type="button" disabled={busy} onClick={() => void refresh()}>刷新</button>
        </div>
        <div className="cache-groups">
          {['local:', 'docker:'].map(scope => {
            const items = report.items.filter(item => item.id.startsWith(scope))
            if (!items.length) return null
            return <fieldset key={scope} disabled={busy}>
              <legend>{scope === 'local:' ? '本机' : '方德 · Docker'}</legend>
              {items.map(({ id, label, bytes }) => (
                <label key={id}>
                  <input type="checkbox" disabled={!bytes} checked={selected.includes(id)}
                    onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(key => key !== id))} />
                  {label}<span>{size(bytes)}</span>
                </label>
              ))}
            </fieldset>
          })}
        </div>
        <p>本机和 Docker 的构建缓存各限 5 GiB。打包成功后，按最近使用时间保留 Electron 基础文件、运行时、DSH 基础资源和依赖各 1 份，安装包 2 份，超限时优先清理最久未用的构建缓存。下载物料、共享工具和 npm 缓存仅手动清理。</p>
        <p>清理后下次打包可能需要重新下载或构建。共享缓存也可能用于其他项目。输出目录中的安装包会保留。</p>
        {report.warnings.map(text => <p className="cache-warning" key={text}>{text}</p>)}
        <div role="status">{message}</div>
      </div>
      <footer>
        <span>已选 {selected.length} 项 · {size(chosen)}</span>
        <button type="button" className="btn btn-ghost" disabled={busy && !!selected.length} onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className="btn btn-primary" disabled={busy || !chosen} onClick={() => void refresh(true)}>清理所选</button>
      </footer>
    </dialog>
  </>
}
