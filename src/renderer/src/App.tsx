import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_CONFIG, type PackConfig, type PackProgress, type PackageType } from '../../shared/types'

export default function App() {
  const [config, setConfig] = useState<PackConfig>(DEFAULT_CONFIG)
  const [progress, setProgress] = useState<PackProgress[]>([])
  const [packing, setPacking] = useState(false)
  const [error, setError] = useState<string>('')

  useEffect(() => {
    window.packApi.loadConfig().then((saved) => {
      if (saved) setConfig((prev) => ({ ...prev, ...saved }))
    })
    const off = window.packApi.onProgress((p) => {
      setProgress((list) => [...list, p])
    })
    return off
  }, [])

  const update = useCallback(<K extends keyof PackConfig>(key: K, value: PackConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: value }))
  }, [])

  const chooseDir = async () => {
    const dir = await window.packApi.chooseOutputDir()
    if (dir) update('outputDir', dir)
  }

  const save = async () => {
    await window.packApi.saveConfig(config)
  }

  const startPack = async () => {
    setError('')
    setProgress([])
    setPacking(true)
    try {
      const result = await window.packApi.startPack(config)
      if (!result.ok) setError(result.error ?? '打包失败')
    } finally {
      setPacking(false)
    }
  }

  const last = progress[progress.length - 1]

  return (
    <div className="app">
      <header className="header">
        <h1>dsh 内网离线打包工具</h1>
        <p className="subtitle">配置参数，一键产出可在内网离线安装的 dsh 桌面应用</p>
      </header>

      <div className="body">
        <section className="form">
          <Field label="dsh 版本" hint="要打包的 DSH 发行版本">
            <input value={config.dshVersion} onChange={(e) => update('dshVersion', e.target.value)} placeholder="例如 0.2.2" />
          </Field>
          <Field label="内网登录页地址" hint="未登录时应用窗口加载的页面">
            <input value={config.loginUrl} onChange={(e) => update('loginUrl', e.target.value)} placeholder="http://10.0.0.5:8080/login" />
          </Field>
          <Field label="内网鉴权接口地址" hint="启动时请求，200 放行 / 401 跳登录">
            <input value={config.authUrl} onChange={(e) => update('authUrl', e.target.value)} placeholder="http://10.0.0.5:8080/api/v1/auth/me" />
          </Field>
          <Field label="nodejs 包" hint="随包固化的 npm 依赖，逗号或换行分隔">
            <textarea value={config.nodePackages} onChange={(e) => update('nodePackages', e.target.value)} rows={3} placeholder="pkg-a@1.0.0, pkg-b@2.0.0" />
          </Field>
          <Field label="插件安装目标" hint="dsh plugin add 的安装目标，每行一个">
            <textarea value={config.pluginTargets} onChange={(e) => update('pluginTargets', e.target.value)} rows={3} placeholder="@team/plugin-a@1.0.0" />
          </Field>
          <Field label="profile" hint="dsh --profile 使用的环境名">
            <input value={config.profile} onChange={(e) => update('profile', e.target.value)} />
          </Field>
          <Field label="包类型" hint="目标操作系统">
            <select value={config.packageType} onChange={(e) => update('packageType', e.target.value as PackageType)}>
              <option value="windows-exe">Windows exe（x64）</option>
              <option value="fangde-deb">方德桌面 linux-x64.deb</option>
            </select>
          </Field>
          <Field label="输出目录" hint="安装包产出位置">
            <div className="dir-row">
              <input value={config.outputDir} readOnly placeholder="选择输出目录" />
              <button type="button" className="btn-ghost" onClick={chooseDir}>选择…</button>
            </div>
          </Field>

          <div className="actions">
            <button type="button" className="btn-ghost" onClick={save}>保存配置</button>
            <button type="button" className="btn-primary" onClick={startPack} disabled={packing}>
              {packing ? '打包中…' : '开始打包'}
            </button>
          </div>
        </section>

        <section className="panel">
          <h2>打包进度</h2>
          <div className="progress-bar">
            <div className="progress-fill" style={{ width: `${last?.percent ?? 0}%` }} />
          </div>
          <p className="progress-phase">{last ? `${last.phase} · ${last.percent}%` : '尚未开始'}</p>
          {error && <p className="error">{error}</p>}
          <ul className="log">
            {progress.map((p, i) => (
              <li key={i} className={`log-${p.level}`}>
                <span className="log-phase">{p.phase}</span>
                <span>{p.message}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="field-hint">{hint}</span>
      {children}
    </label>
  )
}
