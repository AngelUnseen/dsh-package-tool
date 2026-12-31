// 自动发现更新：共享查询、单定时器调度与提示延后状态。
// 只依赖 Node 内置模块，时钟、定时器和检查函数均可注入，便于脱离 Electron 单测。
const crypto = require('node:crypto')
const fs = require('node:fs')

// 首版时间常量集中定义，后台启动等待首次进入工作台再开始计时。
const FIRST_CHECK_DELAY = 30 * 1000
const CHECK_INTERVAL = 6 * 60 * 60 * 1000
const CHECK_JITTER = 5 * 60 * 1000
const RETRY_DELAY = 15 * 60 * 1000
const SNOOZE_DURATION = 24 * 60 * 60 * 1000
const CHECK_TIMEOUT = 15 * 1000

function scopeKey(scope) {
  return crypto.createHash('sha256').update(JSON.stringify([
    String(scope?.baseUrl || ''), String(scope?.platform || ''), String(scope?.currentVersion || '')
  ])).digest('hex').slice(0, 16)
}

// 提示延后记录按服务地址、平台和当前版本隔离；损坏或无法写入均不影响启动。
function loadState(stateFile, scope, log = () => {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    if (raw && raw.key === scopeKey(scope) && typeof raw.version === 'string' && raw.version &&
        Number.isFinite(raw.remindAfter)) {
      return { version: raw.version, remindAfter: raw.remindAfter }
    }
  } catch (error) {
    log('读取自动更新提示记录失败：' + error.message)
  }
  return null
}

function saveState(stateFile, scope, state, log = () => {}) {
  let temp
  try {
    if (!state) {
      fs.rmSync(stateFile, { force: true })
      return
    }
    temp = stateFile + '.' + crypto.randomUUID()
    fs.writeFileSync(temp, JSON.stringify({
      key: scopeKey(scope), version: state.version, remindAfter: state.remindAfter
    }), { mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, stateFile)
  } catch (error) {
    log('保存自动更新提示记录失败：' + error.message)
  } finally {
    if (temp) {
      try { fs.rmSync(temp, { force: true }) } catch { /* 清理失败不影响流程 */ }
    }
  }
}

// 自动与手动检查共用一个进行中的 Promise；以返回 null 表示服务端 hasUpdate=false。
// 15 秒默认超时在此统一设置，无论自动还是手动先发起，并发复用时都有超时保护；
// 仅作用于 checkUpdate，不影响安装包下载。
function createUpdateQuery({ getBaseUrl, getPlatform, getCurrentVersion, isStopped, updater }) {
  let inflight = null
  return function queryUpdate(options = {}) {
    if (isStopped?.()) return Promise.resolve(null)
    const baseUrl = getBaseUrl()
    const platform = getPlatform()
    if (!baseUrl || !platform) return Promise.resolve(null)
    if (inflight) return inflight
    const queryOptions = { timeout: CHECK_TIMEOUT, ...options }
    if (!Number.isFinite(queryOptions.timeout) || queryOptions.timeout <= 0) queryOptions.timeout = CHECK_TIMEOUT
    const task = Promise.resolve().then(() => updater.checkUpdate({
      baseUrl, platform, currentVersion: getCurrentVersion(), ...queryOptions
    }))
    inflight = task.finally(() => { inflight = null })
    return inflight
  }
}

function createAutoUpdateScheduler(options) {
  const {
    enabled = true,
    check,
    stateFile,
    scope,
    log = () => {},
    showNotice = () => {},
    hideNotice = () => {},
    isDisplayable = () => true,
    setTimeout: setTimer = setTimeout,
    clearTimeout: clearTimer = clearTimeout,
    now = Date.now,
    random = Math.random
  } = options

  let started = false
  let stopped = false
  let paused = false
  let timer = null
  let nextCheckAt = 0
  let failures = 0
  // 已发现且用户尚未处理的新版本；展示层隐藏或重建提示时据此恢复，不随提示关闭而丢失。
  let discoveredVersion = ''
  let snoozeState = loadState(stateFile, scope, log)
  let inFlight = null
  let checkAbort = null

  const normalDue = () => now() + CHECK_INTERVAL + Math.round(random() * CHECK_JITTER)
  const clearTimerHandle = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }
  function arm() {
    clearTimerHandle()
    if (!started || stopped || paused) return
    timer = setTimer(() => {
      timer = null
      void runCheck()
    }, Math.max(0, nextCheckAt - now()))
  }

  function applyResult(info) {
    failures = 0
    const version = typeof info?.version === 'string' && info.version.trim() ? info.version.trim() : ''
    if (!version) {
      // 无更新或服务端撤回版本：清除已发现状态、旧提示与延后记录。
      discoveredVersion = ''
      if (snoozeState) {
        snoozeState = null
        saveState(stateFile, scope, null, log)
      }
      hideNotice()
      return
    }
    const muted = !!snoozeState && snoozeState.version === version && now() < snoozeState.remindAfter
    if (snoozeState && !muted) {
      // 延后已到期或服务端换成另一个新版本，清除旧记录。
      snoozeState = null
      saveState(stateFile, scope, null, log)
    }
    if (muted) {
      discoveredVersion = ''
      hideNotice()
      return
    }
    // 保留已发现版本；展示层当前不可展示时由 onDisplayable 恢复，不丢失状态。
    discoveredVersion = version
    if (isDisplayable()) showNotice(discoveredVersion)
  }

  async function runCheck() {
    if (!started || stopped || paused) return
    if (inFlight) return inFlight
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    checkAbort = controller
    inFlight = Promise.resolve()
      .then(() => check({ signal: controller?.signal, timeout: CHECK_TIMEOUT }))
      .then(info => {
        if (stopped) return
        applyResult(info)
        nextCheckAt = normalDue()
      })
      .catch(error => {
        if (stopped) return
        failures += 1
        log('自动检查更新失败：' + error.message)
        // 首次异常 15 分钟后补查一次，仍失败则恢复正常周期。
        nextCheckAt = failures === 1 ? now() + RETRY_DELAY : normalDue()
      })
      .finally(() => {
        inFlight = null
        checkAbort = null
        if (!stopped) arm()
      })
    return inFlight
  }

  function start() {
    if (!enabled || started || stopped) return
    started = true
    nextCheckAt = now() + FIRST_CHECK_DELAY
    arm()
  }

  function onDisplayable() {
    if (stopped) return
    if (!started) {
      start()
      return
    }
    // 展示层（工作台隐藏、关于窗口关闭等）主动关闭提示后，回到可展示状态即重新提示。
    if (discoveredVersion && isDisplayable()) showNotice(discoveredVersion)
    if (!paused && !inFlight && nextCheckAt <= now()) void runCheck()
  }

  function onResume() {
    if (stopped || !started || paused || inFlight) return
    if (nextCheckAt <= now()) void runCheck()
  }

  function snooze(version) {
    if (!version || stopped) return
    const target = String(version)
    // 只清除与当前提示一致的已发现版本，避免过期的延后动作误清更高版本。
    if (discoveredVersion && discoveredVersion !== target) return
    snoozeState = { version: target, remindAfter: now() + SNOOZE_DURATION }
    saveState(stateFile, scope, snoozeState, log)
    discoveredVersion = ''
    hideNotice()
  }

  // 手动检查成功后同步提示与下一次调度，失败时不改动自动周期和上次成功结果。
  function refresh(info) {
    if (stopped) return
    applyResult(info)
    nextCheckAt = normalDue()
    arm()
  }

  function setPaused(value) {
    paused = !!value
    if (paused) {
      clearTimerHandle()
      hideNotice()
    } else if (started && !stopped) {
      nextCheckAt = normalDue()
      arm()
      if (discoveredVersion && isDisplayable()) showNotice(discoveredVersion)
    }
  }

  // 完成升级时清除已发现状态与延后记录，并停止调度。
  function clear() {
    discoveredVersion = ''
    if (snoozeState) {
      snoozeState = null
      saveState(stateFile, scope, null, log)
    }
    stop()
  }

  function stop() {
    stopped = true
    clearTimerHandle()
    try { checkAbort?.abort?.() } catch { /* 中止失败不影响退出 */ }
    discoveredVersion = ''
    hideNotice()
  }

  return {
    start, stop, clear, onDisplayable, onResume, snooze, refresh, setPaused,
    get nextCheckAt() { return nextCheckAt },
    get started() { return started },
    get stopped() { return stopped },
    get discoveredVersion() { return discoveredVersion }
  }
}

module.exports = {
  FIRST_CHECK_DELAY,
  CHECK_INTERVAL,
  CHECK_JITTER,
  RETRY_DELAY,
  SNOOZE_DURATION,
  CHECK_TIMEOUT,
  scopeKey,
  loadState,
  saveState,
  createUpdateQuery,
  createAutoUpdateScheduler
}
