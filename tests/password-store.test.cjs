const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')

const source = fs.readFileSync(path.join(__dirname, '..', 'templates', 'app', 'password-store.cjs'), 'utf8')
const keyDir = '/home/u/.local/share/DeepSeek Harness/keys'

function mockFs(uid = 1000) {
  const entries = new Map()
  return {
    entries,
    mkdirSync(p, opts) {
      // 与真实 mkdirSync 一致：目录已存在时不改动其权限。
      if (entries.has(p)) return
      const mode = opts?.mode ?? 0o777
      entries.set(p, { dir: true, mode, uid, isDirectory: () => true, isFile: () => false })
    },
    lstatSync(p) {
      const entry = entries.get(p)
      if (!entry) throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' })
      return entry
    },
    existsSync(p) { return entries.has(p) },
    writeFileSync(p, buf, opts) {
      const data = Buffer.from(buf)
      entries.set(p, {
        file: true, mode: opts?.mode ?? 0o666, uid, size: data.length, data,
        isDirectory: () => false, isFile: () => true
      })
    },
    readFileSync(p) { return entries.get(p)?.data }
  }
}

function loadStore({ fs: files = mockFs(), backend = 'basic_text', available = true,
  platform = 'linux', uid = 1000, scope = ['profile', 'http://auth'], noBackendApi = false } = {}) {
  const module = { exports: {} }
  const sandbox = {
    module,
    Buffer,
    process: { getuid: () => uid },
    require(id) {
      if (id === 'node:fs') return files
      if (id === 'node:path') return path
      if (id === 'node:crypto') return crypto
      throw new Error('unexpected require: ' + id)
    }
  }
  vm.runInNewContext(source, sandbox, { filename: 'password-store.cjs' })
  const safeStorage = {
    isEncryptionAvailable: () => available,
    ...(noBackendApi ? {} : { getSelectedStorageBackend: () => backend }),
    encryptString: (s) => Buffer.from('SAFE:' + s),
    decryptString: (b) => {
      const s = b.toString()
      if (!s.startsWith('SAFE:')) throw new Error('bad ciphertext')
      return s.slice(5)
    }
  }
  return module.exports({ safeStorage, platform, keyDir, scope })
}

test('basic_text 后端走本地密钥，可加密解密且跨进程可读', () => {
  const files = mockFs()
  const first = loadStore({ fs: files })
  const encrypted = first.encrypt('zhangsan', 'MyP@ssw0rd')
  assert.ok(encrypted.startsWith('local-v1:'), '无密钥环时应使用本地密钥格式')

  const second = loadStore({ fs: files })
  assert.equal(second.decrypt('zhangsan', encrypted), 'MyP@ssw0rd')
})

test('本地密钥密文绑定用户名与配置，换用户或配置无法解密', () => {
  const files = mockFs()
  const store = loadStore({ fs: files })
  const encrypted = store.encrypt('zhangsan', 'MyP@ssw0rd')
  assert.throws(() => store.decrypt('lisi', encrypted))

  const otherScope = loadStore({ fs: files, scope: ['profile', 'http://other'] })
  assert.throws(() => otherScope.decrypt('zhangsan', encrypted))
})

test('有密钥环时仍走 safeStorage，保持原有保护级别', () => {
  const store = loadStore({ backend: 'gnome_libsecret' })
  const encrypted = store.encrypt('zhangsan', 'MyP@ssw0rd')
  assert.equal(encrypted, Buffer.from('SAFE:MyP@ssw0rd').toString('base64'))
  assert.equal(store.decrypt('zhangsan', encrypted), 'MyP@ssw0rd')
})

test('后端返回 unknown 或方法缺失时保守走本地密钥', () => {
  for (const options of [{ backend: 'unknown' }, { noBackendApi: true }]) {
    const files = mockFs()
    const store = loadStore({ fs: files, ...options })
    const encrypted = store.encrypt('zhangsan', 'pw')
    assert.ok(encrypted.startsWith('local-v1:'), '不确定的后端不得使用硬编码口令')
    assert.equal(loadStore({ fs: files, ...options }).decrypt('zhangsan', encrypted), 'pw')
  }
})

test('旧版 safeStorage 密文（无前缀）仍可解密', () => {
  const store = loadStore()
  const legacy = Buffer.from('SAFE:legacy-password').toString('base64')
  assert.equal(store.decrypt('zhangsan', legacy), 'legacy-password')
})

test('密钥目录或文件权限异常时拒绝使用本地密钥', () => {
  const looseDir = mockFs()
  looseDir.mkdirSync(keyDir, { mode: 0o755 })
  assert.throws(() => loadStore({ fs: looseDir }).encrypt('zhangsan', 'pw'), /密钥目录权限异常/)

  const looseFile = mockFs()
  const store = loadStore({ fs: looseFile })
  store.encrypt('zhangsan', 'pw')
  const keyFile = path.join(keyDir, 'password.key')
  looseFile.entries.get(keyFile).mode = 0o644
  assert.throws(() => store.decrypt('zhangsan', 'local-v1:AAAA'), /密钥文件异常/)
})

test('无密钥环时非 Linux 平台仍走 safeStorage，不落本地密钥', () => {
  const files = mockFs()
  const store = loadStore({ platform: 'win32', fs: files })
  const encrypted = store.encrypt('zhangsan', 'pw')
  assert.ok(!encrypted.startsWith('local-v1:'))
  assert.equal(files.existsSync(path.join(keyDir, 'password.key')), false)
})
