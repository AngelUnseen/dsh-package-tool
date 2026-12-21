const fs = require('node:fs')
const path = require('node:path')
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto')

// 旧版 safeStorage 密文为纯 base64。密钥环状态改变后仍按保存时的格式读取。
const prefix = 'local-v1:'

module.exports = function passwordStore({ safeStorage, platform, keyDir, scope }) {
  function localKey(create) {
    if (platform !== 'linux') throw new Error('不支持本地密钥')
    const file = path.join(keyDir, 'password.key')
    if (create) fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 })
    const dir = fs.lstatSync(keyDir)
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
      throw new Error('密钥目录权限异常')
    }
    if (create && !fs.existsSync(file)) {
      fs.writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 })
    }
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size !== 32) {
      throw new Error('密钥文件异常')
    }
    return fs.readFileSync(file)
  }

  const context = username => Buffer.from(JSON.stringify([scope, username]))

  // Linux 上只有明确识别为真实密钥环才用 safeStorage。basic_text / unknown /
  // 方法缺失一律用本地密钥：这些情况下硬编码口令随进程变化，不能持久化。
  function useSystemStore() {
    if (platform !== 'linux') return safeStorage.isEncryptionAvailable()
    if (typeof safeStorage.getSelectedStorageBackend !== 'function') return false
    const backend = safeStorage.getSelectedStorageBackend()
    return safeStorage.isEncryptionAvailable() &&
      ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(backend)
  }

  return {
    encrypt(username, password) {
      if (useSystemStore()) {
        return safeStorage.encryptString(password).toString('base64')
      }
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', localKey(true), iv)
      cipher.setAAD(context(username))
      const body = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
      return prefix + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
    },
    decrypt(username, value) {
      if (!value.startsWith(prefix)) {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥环不可用')
        return safeStorage.decryptString(Buffer.from(value, 'base64'))
      }
      const data = Buffer.from(value.slice(prefix.length), 'base64')
      const decipher = createDecipheriv('aes-256-gcm', localKey(false), data.subarray(0, 12))
      decipher.setAAD(context(username))
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
    }
  }
}
