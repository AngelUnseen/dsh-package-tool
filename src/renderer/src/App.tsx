import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { DEFAULT_CONFIG, INSTALLER_SUFFIX, installerPreview, type AuthMethod, type PackConfig, type PackProgress, type PackageType } from '../../shared/types'
import { Changelog } from './Changelog'
import { AUTH_METHODS, NODE_MIN_VERSION, VERSION_RE, validAuthBaseUrl, validProfile, atLeastVersion } from '../../shared/constants'

/* ------------------------------------------------------------------ */
/* 常量                                                                 */
/* ------------------------------------------------------------------ */

type StringConfigKey = Exclude<keyof PackConfig, 'packageType' | 'authMethod'>
type StageState = '' | 'active' | 'done' | 'fail'
type LogLevel = 'info' | 'ok' | 'warn' | 'err'
type StatusKind = 'idle' | 'building' | 'done'

interface LogItem {
  id: number
  time: string
  level: LogLevel
  msg: string
}

interface TextFieldProps {
  name: StringConfigKey
  label: string
  required?: boolean
  value: string
  onChange: (value: string) => void
  onBlur: () => void
  placeholder?: string
  mono?: boolean
  readOnly?: boolean
  state: 'ok' | 'error' | 'idle'
  errorMessage?: string
  /** 自定义输入区（例如输出目录的只读输入 + 浏览按钮） */
  control?: ReactNode
}

const STAGE_NAMES = {
  'check-dsh': '检查 DSH 版本',
  'check-node': '检查 Node.js 版本',
  'check-pnpm': '检查 pnpm 版本',
  'check-python': '检查 Python 版本',
  'download-dsh': '下载 DSH',
  'download-node': '下载 Node.js',
  'download-pnpm': '下载 pnpm',
  'download-python': '下载 Python',
  'extract-runtime': '解压运行时',
  'build-installer': '生成安装包'
}
const STAGES = Object.values(STAGE_NAMES)
const PHASE_TO_STAGE = Object.fromEntries(Object.keys(STAGE_NAMES).map((phase, i) => [phase, i]))

const REQUIRED_FIELDS: StringConfigKey[] = [
  'dshVersion',
  'productVersion',
  'profile',
  'authBaseUrl',
  'nodePackages',
  'outputDir',
  'pnpmVersion',
  'pythonVersion'
]

const FIELD_ERRORS: Partial<Record<StringConfigKey, string>> = {
  dshVersion: '请填写 dsh 版本',
  productVersion: '请填写有效的应用版本，例如 1.0.0',
  profile: '请填写有效的 profile 目录名',
  authBaseUrl: '请填写有效的 http(s) 地址',
  nodePackages: `请填写 Node.js 版本（≥${NODE_MIN_VERSION}）`,
  outputDir: '请选择输出目录',
  pnpmVersion: '请填写有效的 pnpm 版本',
  pythonVersion: '请填写有效的 Python 版本'
}

const LEVEL_LABEL: Record<LogLevel, string> = {
  info: '进度',
  ok: '完成',
  warn: '提醒',
  err: '错误'
}

const TYPE_CARDS: Array<{ value: PackageType; title: string; sub: string; icon: ReactNode }> = [
  { value: 'windows-exe', title: 'Windows 安装包', sub: INSTALLER_SUFFIX['windows-exe'], icon: <IconMonitor /> },
  { value: 'fangde-deb', title: '方德 安装包', sub: INSTALLER_SUFFIX['fangde-deb'], icon: <IconShield /> }
]

/* ------------------------------------------------------------------ */
/* 工具                                                                 */
/* ------------------------------------------------------------------ */

function isValidField(key: StringConfigKey, value: string): boolean {
  const v = value.trim()
  switch (key) {
    case 'authBaseUrl':
      return validAuthBaseUrl(v)
    case 'dshVersion':
    case 'productVersion':
    case 'pnpmVersion':
    case 'pythonVersion':
      return VERSION_RE.test(v)
    case 'nodePackages':
      return VERSION_RE.test(v) && atLeastVersion(v, NODE_MIN_VERSION)
    case 'profile':
      return validProfile(v)
    case 'outputDir':
      return v.length > 0
    default:
      return true
  }
}

function splitTags(raw: string): string[] {
  return raw.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)
}

function nowTime(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/* ------------------------------------------------------------------ */
/* 图标                                                                 */
/* ------------------------------------------------------------------ */

function IconCheck() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5L19 7" /></svg>
}
function IconCross() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
}
function IconBolt() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" /></svg>
}
function IconInfo() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" /></svg>
}
function IconFolder() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" /></svg>
}
function IconBox() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8l-9-5-9 5 9 5 9-5z" /><path d="M3 8v8l9 5 9-5V8" /><path d="M12 13v8" /></svg>
}
function IconMonitor() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="4" width="18" height="13" rx="1.5" /><path d="M8 21h8M12 17v4" /></svg>
}
function IconShield() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 5l8-3 8 3v9c0 4-3.5 6-8 7-4.5-1-8-3-8-7V5z" /><path d="M9 11l2 2 4-4" /></svg>
}
function IconSpinner() {
  return <svg className="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3a9 9 0 1 0 9 9" /></svg>
}
/* ------------------------------------------------------------------ */
/* 字段组件                                                             */
/* ------------------------------------------------------------------ */

function TextField({
  name,
  label,
  required,
  value,
  onChange,
  onBlur,
  placeholder,
  mono,
  readOnly,
  state,
  errorMessage,
  control
}: TextFieldProps) {
  return (
    <div className={`field${state === 'error' ? ' error' : ''}`} data-field={name}>
      <label>{label}{required && <span className="req">*</span>}</label>
      {control ?? (
        <div className="input-wrap">
          <input
            className={`input${mono ? ' input-mono' : ''}`}
            value={value}
            placeholder={placeholder}
            readOnly={readOnly}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onBlur}
          />
        </div>
      )}
      {state === 'error' && <span className="err-msg">{errorMessage}</span>}
    </div>
  )
}

function IconChevron() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
}

function SelectField({ label, value, options, onChange }: {
  label: string
  value: string
  options: Array<{ value: string; label: string }>
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const selected = options.find((opt) => opt.value === value)

  useEffect(() => {
    if (!open) return
    const onDocMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onDocKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onDocKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onDocKeyDown)
    }
  }, [open])

  return (
    <div className={selected ? "field" : "field error"} data-field="authMethod" ref={rootRef}>
      <label>{label}<span className="req">*</span></label>
      <div className="select-custom">
        <button
          type="button"
          className="select-trigger"
          aria-label={label}
          aria-invalid={!selected}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setOpen(true)
            }
          }}
        >
          <span className="select-value">{selected?.label ?? ''}</span>
          <span className="select-arrow"><IconChevron /></span>
        </button>
        {open && (
          <div className="select-menu" role="listbox">
            {options.map((opt) => (
              <button
                type="button"
                key={opt.value}
                role="option"
                aria-selected={opt.value === value}
                className={`select-option${opt.value === value ? ' selected' : ''}`}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                }}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {!selected && <span className="err-msg">请选择有效的鉴权方式</span>}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 主组件                                                               */
/* ------------------------------------------------------------------ */

export default function App() {
  const [config, setConfig] = useState<PackConfig>(DEFAULT_CONFIG)
  const [checks, setChecks] = useState<Partial<Record<StringConfigKey, 'editing' | 'checked'>>>({})
  const [sizes, setSizes] = useState<Record<number, string>>({})
  const [logs, setLogs] = useState<LogItem[]>([])
  const [packing, setPacking] = useState(false)
  const [status, setStatus] = useState<StatusKind>('idle')
  const [stageStates, setStageStates] = useState<StageState[]>(STAGES.map(() => ''))
  const [completed, setCompleted] = useState(false)
  const [toast, setToast] = useState({ text: '', success: false })
  const [shake, setShake] = useState(false)
  const [pluginTags, setPluginTags] = useState<string[]>(() => splitTags(DEFAULT_CONFIG.pluginTargets))
  const [pluginDraft, setPluginDraft] = useState('')

  const logIdRef = useRef(0)
  const stageCursorRef = useRef(-1)
  const logRef = useRef<HTMLDivElement>(null)
  const pluginInputRef = useRef<HTMLInputElement>(null)
  const toastTimer = useRef<number | undefined>(undefined)

  const update = useCallback(<K extends keyof PackConfig>(key: K, value: PackConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: value }))
  }, [])

  const appendLog = useCallback((level: LogLevel, msg: string) => {
    const item: LogItem = { id: ++logIdRef.current, time: nowTime(), level, msg }
    setLogs((prev) => [...prev, item])
  }, [])

  const showToast = useCallback((text: string, success = false) => {
    setToast({ text, success })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast({ text: '', success: false }), 3000)
  }, [])

  /** 真实 onProgress：日志来自后端推送，阶段按稳定 phase 标识直映点亮 */
  const handleProgress = useCallback((p: PackProgress) => {
    const level: LogLevel = p.level === 'success' ? 'ok' : p.level === 'error' ? 'err' : p.level
    if (p.download) {
      const { received, total } = p.download
      if (total == null && received === 0) return
      const mb = (n: number) => Number((n / 1e6).toFixed(2)) + 'MB'
      const size = mb(received) + ' / ' + (total == null ? '—' : mb(total))
      setSizes((prev) => ({ ...prev, [PHASE_TO_STAGE[p.phase]]: size }))
      return
    }
    appendLog(level, p.message)

    const hint = PHASE_TO_STAGE[p.phase]
    if (hint !== undefined && hint > stageCursorRef.current) {
      stageCursorRef.current = hint
      setStageStates(STAGES.map((_, i) => (i < hint ? 'done' : i === hint ? 'active' : '')))
    }
    if (p.level === 'error') {
      setStageStates((prev) => prev.map((s, i) => (i === stageCursorRef.current ? 'fail' : s)))
    }
  }, [appendLog])

  useEffect(() => {
    window.packApi.loadConfig().then((saved) => {
      if (saved) setConfig((prev) => ({ ...prev, ...saved }))
    })
    return window.packApi.onProgress(handleProgress)
  }, [handleProgress])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs])

  useEffect(() => {
    const fromConfig = splitTags(config.pluginTargets)
    setPluginTags((prev) =>
      prev.length === fromConfig.length && prev.every((t, i) => t === fromConfig[i]) ? prev : fromConfig
    )
  }, [config.pluginTargets])

  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  const commitTags = useCallback((next: string[]) => {
    const unique = Array.from(new Set(next))
    setPluginTags(unique)
    update('pluginTargets', unique.join(','))
  }, [update])

  const chooseDir = async () => {
    const dir = await window.packApi.chooseOutputDir()
    if (dir) {
      update('outputDir', dir)
      setChecks(prev => ({ ...prev, outputDir: 'checked' }))
    }
  }

  const invalidFields = REQUIRED_FIELDS.filter(key => !isValidField(key, config[key]))

  const triggerShake = () => {
    setShake(false)
    window.setTimeout(() => setShake(true), 20)
    window.setTimeout(() => setShake(false), 500)
  }

  const startPack = async () => {
    if (packing) return
    setChecks(Object.fromEntries(REQUIRED_FIELDS.map(key => [key, 'checked'])))
    if (!AUTH_METHODS.some(method => method.id === config.authMethod)) {
      triggerShake()
      showToast('请选择有效的鉴权方式')
      return
    }
    if (invalidFields.length) {
      triggerShake()
      showToast(FIELD_ERRORS[invalidFields[0]] || '请先完善必填项')
      return
    }

    setPacking(true)
    setStatus('building')
    setCompleted(false)
    setSizes({})
    setLogs([])
    stageCursorRef.current = -1
    setStageStates(STAGES.map(() => ''))
    appendLog('info', `开始打包应用 ${config.productVersion.trim()}（${config.packageType === 'windows-exe' ? 'Windows' : '方德桌面'}）`)

    try {
      const result = await window.packApi.startPack(config)
      if (!result.ok) {
        setStageStates((prev) => prev.map((s, i) => (i === stageCursorRef.current ? 'fail' : s)))
        setStatus('idle')
        appendLog('err', result.error ?? '打包失败')
        showToast(result.error ?? '打包失败')
      } else {
        setStageStates(STAGES.map(() => 'done'))
        setStatus('done')
        setCompleted(true)
        showToast('打包完成，安装包已生成', true)
      }
    } catch {
      const message = '无法获取打包结果，请重新打开工具后重试。'
      setStageStates((prev) => prev.map((s, i) => (i === stageCursorRef.current ? 'fail' : s)))
      setStatus('idle')
      appendLog('err', message)
      showToast(message)
    } finally {
      setPacking(false)
    }
  }

  /* 标签输入 */
  const onPluginKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      commitTags([...pluginTags, ...splitTags(pluginDraft)])
      setPluginDraft('')
    } else if (e.key === 'Backspace' && !pluginDraft && pluginTags.length) {
      commitTags(pluginTags.slice(0, -1))
    }
  }
  const onPluginBlur = () => {
    if (pluginDraft.trim()) {
      commitTags([...pluginTags, ...splitTags(pluginDraft)])
      setPluginDraft('')
    }
  }
  const onPluginPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text')
    if (/[,\n]/.test(text)) {
      e.preventDefault()
      commitTags([...pluginTags, ...splitTags(`${pluginDraft},${text}`)])
      setPluginDraft('')
    }
  }
  const removeTag = (idx: number) => commitTags(pluginTags.filter((_, i) => i !== idx))
  const focusPluginInput = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!(e.target as HTMLElement).closest('.tag-x')) pluginInputRef.current?.focus()
  }

  const textField = (key: StringConfigKey, label: string, placeholder: string, extra?: Partial<TextFieldProps>) => (
    <TextField
      name={key}
      label={label}
      required
      mono={key !== 'profile'}
      value={config[key]}
      onChange={value => {
        update(key, value)
        setChecks(prev => ({ ...prev, [key]: 'editing' }))
      }}
      onBlur={() => {
        if (checks[key] === 'editing') setChecks(prev => ({ ...prev, [key]: 'checked' }))
      }}
      placeholder={placeholder}
      state={checks[key] !== 'checked' ? 'idle' : invalidFields.includes(key) ? 'error' : 'ok'}
      errorMessage={FIELD_ERRORS[key]}
      {...extra}
    />
  )

  const statusLabel = status === 'building' ? '打包中' : status === 'done' ? '已完成' : '待机'

  return (
    <>
      <div className="window">
        {/* Header */}
        <div className="header">
          <div className="brand-mark"><IconBox /></div>
          <div><h1>dsh 内网应用打包工具</h1></div>
          <Changelog />
        </div>

        {/* 主体：左表单 + 右控制台 */}
        <div className="main">
          <div className="form-surface">
            <div className="form-scroll">
              {/* 基础信息 */}
              <section className="section">
                <div className="type-grid" role="radiogroup" aria-label="包类型">
                  {TYPE_CARDS.map((card) => {
                    const selected = config.packageType === card.value
                    return (
                      <div
                        key={card.value}
                        className={`type-card${selected ? ' selected' : ''}`}
                        role="radio"
                        aria-checked={selected}
                        tabIndex={0}
                        onClick={() => update('packageType', card.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            update('packageType', card.value)
                          }
                        }}
                      >
                        <div className="tc-icon">{card.icon}</div>
                        <div><strong>{card.title}</strong><div className="tc-sub">{card.sub}</div></div>
                        <span className="tc-check"><IconCheck /></span>
                      </div>
                    )
                  })}
                </div>
                <div className="field-grid runtimes" style={{ marginTop: 16 }}>
                  {textField('dshVersion', 'dsh 版本', '例如 0.2.2-rc.5')}
                  {textField('productVersion', '应用版本', '例如 1.0.0')}
                  {textField('profile', 'profile', '例如 web')}
                </div>
              </section>

              {/* 鉴权配置 */}
              <section className="section">
                <div className="field-grid">
                  {textField('authBaseUrl', '鉴权地址', 'http://10.0.0.5:8080')}
                  <SelectField
                    label="鉴权方式"
                    value={config.authMethod}
                    options={AUTH_METHODS.map((m) => ({ value: m.id, label: m.label }))}
                    onChange={(value) => update('authMethod', value as AuthMethod)}
                  />
                </div>
              </section>

              {/* 依赖与插件 */}
              <section className="section">
                <div className="field-grid runtimes">
                  {textField('nodePackages', 'Node.js 版本', '24.9.0', { mono: true })}
                  {textField('pnpmVersion', 'pnpm 版本', '11.28.5', { mono: true })}
                  {textField('pythonVersion', 'Python 版本', '3.13.8', { mono: true })}
                  <div className="field full" data-field="pluginTargets">
                    <label>挂载插件</label>
                    <div className="tag-input" onClick={focusPluginInput}>
                      {pluginTags.map((tag, i) => (
                        <span className="tag" key={`${tag}-${i}`}>
                          {tag}
                          <span
                            className="tag-x"
                            role="button"
                            tabIndex={0}
                            aria-label={`移除 ${tag}`}
                            onClick={(e) => { e.stopPropagation(); removeTag(i) }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                e.stopPropagation()
                                removeTag(i)
                              }
                            }}
                          >
                            <IconCross />
                          </span>
                        </span>
                      ))}
                      <input
                        ref={pluginInputRef}
                        className="tag-input__field"
                        value={pluginDraft}
                        placeholder="输入插件名后回车添加，可带 --registry=<内网私服地址>"
                        onChange={(e) => setPluginDraft(e.target.value)}
                        onKeyDown={onPluginKeyDown}
                        onBlur={onPluginBlur}
                        onPaste={onPluginPaste}
                      />
                    </div>
                  </div>
                </div>
              </section>

              {/* 输出设置 */}
              <section className="section">
                <div className="field-grid one-col">
                  {textField('outputDir', '输出目录', '选择安装包产出位置', {
                    control: (
                      <div className="dir-row">
                        <input className="input input-mono" value={config.outputDir} placeholder="选择安装包产出位置" readOnly />
                        <button type="button" className="btn-browse" onClick={chooseDir}><IconFolder />浏览</button>
                      </div>
                    )
                  })}
                </div>
              </section>
            </div>

            {/* 底部操作栏 */}
            <div className="form-actions">
              <span className="gate-hint">
                <IconBox />安装包预览 <b className="ap-name">{installerPreview(config)}</b>
              </span>
              <span className="spacer" />
              <button
                type="button"
                className={`btn btn-primary${packing ? ' running' : ''}${shake ? ' shake' : ''}`}
                onClick={startPack}
                disabled={packing}
              >
                {packing ? <IconSpinner /> : <IconBolt />}
                <span>{packing ? '打包中…' : completed ? '重新打包' : '开始打包'}</span>
              </button>
            </div>
          </div>

          {/* 控制台 */}
          <aside className="console">
            <div className="console-head">
              <h2>控制台</h2>
              <span className={`status-pill${status === 'building' ? ' building' : status === 'done' ? ' done' : ''}`}>{statusLabel}</span>
            </div>

            <div className="console-scroll">
              <div className="cblock">
                <ol className="stages">
                  {STAGES.map((name, i) => (
                    <li key={name} className={stageStates[i]}>
                      <span className="st-dot">
                        {stageStates[i] === 'done' ? <IconCheck /> : stageStates[i] === 'fail' ? <IconCross /> : null}
                      </span>
                      <span className="st-name">{name}</span>
                      {sizes[i] && <span className="st-size">（{sizes[i]}）</span>}
                    </li>
                  ))}
                </ol>
              </div>
            </div>

            <div className="cblock log-block">
              <div className="cblock-title">运行日志</div>
              <div className="log-wrap" ref={logRef}>
                {logs.length === 0 ? (
                  <div className="log-empty">点击「开始打包」后，这里会显示打包进度。</div>
                ) : (
                  logs.map((line) => (
                    <div className={`log-line ${line.level}`} key={line.id}>
                      <span className="t">{line.time}</span>
                      <span className="lv">{LEVEL_LABEL[line.level]}</span>
                      <span className="msg">{line.msg}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </aside>
        </div>
      </div>

      <div role="status" className={`toast${toast.text ? ' show' : ''}${toast.success ? ' success' : ''}`}>
        {toast.success ? <IconCheck /> : <IconInfo />}
        <span>{toast.text}</span>
      </div>
    </>
  )
}
