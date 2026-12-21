'use strict'

// 设备快捷键偏好存储：复用从 DSH 原生协议移植的 ShortcutPersistence，
// 把配置落在 userData/keybindings.json（与原生 desktop 同路径），
// 并在每次接受快照后向订阅者发布，供工作台 UI 刷新键位显示。
const fs = require('node:fs/promises')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { ShortcutPersistence } = require('./shortcuts-protocol.cjs')

const platformOf = platform => platform === 'win32' ? 'windows'
  : platform === 'darwin' ? 'macos' : 'linux'

async function writeFileAtomic(filename, content) {
  await fs.mkdir(path.dirname(filename), { recursive: true })
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' })
    await fs.rename(temp, filename)
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
}

function createShortcutStore(userData, platform, publish) {
  const file = path.join(userData, 'keybindings.json')
  const storage = {
    read: async () => {
      try {
        return await fs.readFile(file, 'utf8')
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },
    write: raw => writeFileAtomic(file, raw)
  }
  // 原生 desktop 的 rereadBeforeWrite=false：单写协调器串行化，无需每次写前重读。
  return new ShortcutPersistence(storage, 'desktop', platformOf(platform), false, publish)
}

module.exports = { createShortcutStore, platformOf }
