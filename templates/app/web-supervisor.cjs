'use strict'

// 本地工作台服务（dsh web）的端口选择与异常恢复策略；纯 Node 模块，便于脱离 Electron 单测。
const netCore = require('node:net')

const MAX_PORT_TRIES = 20
const WEB_RESTART_DELAYS = [5000, 15000, 30000]
const MAX_WEB_RESTARTS = WEB_RESTART_DELAYS.length
const WEB_STABLE_MS = 5 * 60 * 1000

// 探测单个端口是否可用；探针关闭后才返回，避免紧接着启动的子进程撞上监听冲突。
function probePort(port, host, createServer = netCore.createServer) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

// 从默认端口起顺延寻找空闲端口，返回实际可用端口；连续 maxTries 个端口都占用时抛错。
async function choosePort({ basePort, host, maxTries = MAX_PORT_TRIES, createServer, log } = {}) {
  const start = Number(basePort)
  const tries = Number(maxTries)
  if (!Number.isInteger(start) || start < 1 || start > 65535) {
    throw new Error('本机端口配置无效：' + basePort)
  }
  let lastError
  for (let offset = 0; offset < tries; offset++) {
    const candidate = start + offset
    if (candidate > 65535) break
    try {
      const selected = await probePort(candidate, host, createServer)
      if (selected !== start) log?.('本机端口 ' + start + ' 已占用，改用端口 ' + selected)
      return selected
    } catch (error) {
      lastError = error
    }
  }
  const end = Math.min(start + tries - 1, 65535)
  throw new Error('本机端口 ' + start + ' 至 ' + end + ' 均被占用，请关闭占用程序后重试' +
    (lastError?.code ? '（' + lastError.code + '）' : ''))
}

module.exports = { MAX_PORT_TRIES, MAX_WEB_RESTARTS, WEB_RESTART_DELAYS, WEB_STABLE_MS, probePort, choosePort }
