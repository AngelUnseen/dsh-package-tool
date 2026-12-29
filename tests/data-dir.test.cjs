const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DATA_DIR_NAME, LEGACY_DIR_NAME, migrateDataDir } = require('../templates/app/data-dir.cjs')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-data-dir-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('没有旧目录时直接返回新目录且不创建目录', t => {
  const root = fixture(t)
  const result = migrateDataDir(root, 'web')
  assert.equal(result.dir, path.join(root, DATA_DIR_NAME, 'web'))
  assert.equal(result.migrated, false)
  assert.equal(fs.existsSync(path.join(root, DATA_DIR_NAME)), false)
})

test('旧目录存在时整体重命名到新目录并清理空的旧根目录', t => {
  const root = fixture(t)
  const legacy = path.join(root, LEGACY_DIR_NAME, 'web')
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'credentials.json'), '{"username":"u"}')
  fs.writeFileSync(path.join(legacy, 'startup.log'), 'log')

  const result = migrateDataDir(root, 'web')
  const target = path.join(root, DATA_DIR_NAME, 'web')
  assert.equal(result.dir, target)
  assert.equal(result.migrated, true)
  assert.equal(result.from, legacy)
  assert.equal(fs.readFileSync(path.join(target, 'credentials.json'), 'utf8'), '{"username":"u"}')
  assert.equal(fs.existsSync(path.join(legacy, 'startup.log')), false)
  assert.equal(fs.existsSync(path.join(root, LEGACY_DIR_NAME)), false)
})

test('旧根目录下还有其他 profile 时只迁移当前 profile 并保留旧根目录', t => {
  const root = fixture(t)
  const legacyWeb = path.join(root, LEGACY_DIR_NAME, 'web')
  const legacyOther = path.join(root, LEGACY_DIR_NAME, 'desktop')
  fs.mkdirSync(legacyWeb, { recursive: true })
  fs.mkdirSync(legacyOther, { recursive: true })
  fs.writeFileSync(path.join(legacyWeb, 'a.txt'), 'web')
  fs.writeFileSync(path.join(legacyOther, 'b.txt'), 'other')

  const result = migrateDataDir(root, 'web')
  assert.equal(result.dir, path.join(root, DATA_DIR_NAME, 'web'))
  assert.equal(result.migrated, true)
  assert.equal(fs.readFileSync(path.join(root, DATA_DIR_NAME, 'web', 'a.txt'), 'utf8'), 'web')
  assert.equal(fs.readFileSync(path.join(legacyOther, 'b.txt'), 'utf8'), 'other')
  assert.equal(fs.existsSync(path.join(root, LEGACY_DIR_NAME)), true)
})

test('新目录已有内容时不再覆盖旧目录', t => {
  const root = fixture(t)
  const legacy = path.join(root, LEGACY_DIR_NAME, 'web')
  const target = path.join(root, DATA_DIR_NAME, 'web')
  fs.mkdirSync(legacy, { recursive: true })
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'startup.log'), 'old')
  fs.writeFileSync(path.join(target, 'startup.log'), 'new')

  const result = migrateDataDir(root, 'web')
  assert.equal(result.dir, target)
  assert.equal(result.migrated, false)
  assert.equal(fs.readFileSync(path.join(target, 'startup.log'), 'utf8'), 'new')
  assert.equal(fs.readFileSync(path.join(legacy, 'startup.log'), 'utf8'), 'old')
})

test('新目录是空目录（如被预创建）时仍完成迁移', t => {
  const root = fixture(t)
  const legacy = path.join(root, LEGACY_DIR_NAME, 'web')
  const target = path.join(root, DATA_DIR_NAME, 'web')
  fs.mkdirSync(legacy, { recursive: true })
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'credentials.json'), '{}')

  const result = migrateDataDir(root, 'web')
  assert.equal(result.dir, target)
  assert.equal(result.migrated, true)
  assert.equal(fs.existsSync(path.join(target, 'credentials.json')), true)
})

test('迁移失败时回退到旧目录并保留原数据', t => {
  const root = fixture(t)
  const legacy = path.join(root, LEGACY_DIR_NAME, 'web')
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'startup.log'), 'old')
  // 新根目录被同名文件占用，mkdir/rename 必然失败（模拟旧版进程占用等不可迁移情况）。
  fs.writeFileSync(path.join(root, DATA_DIR_NAME), 'blocked')

  const result = migrateDataDir(root, 'web')
  assert.equal(result.dir, legacy)
  assert.equal(result.migrated, false)
  assert.ok(result.error)
  assert.equal(fs.readFileSync(path.join(legacy, 'startup.log'), 'utf8'), 'old')
})

test('Linux 本地密钥目录使用同一迁移规则', t => {
  const root = fixture(t)
  const legacyKeys = path.join(root, LEGACY_DIR_NAME, 'keys')
  fs.mkdirSync(legacyKeys, { recursive: true })
  fs.writeFileSync(path.join(legacyKeys, 'password.key'), 'k')

  const result = migrateDataDir(root, 'keys')
  assert.equal(result.dir, path.join(root, DATA_DIR_NAME, 'keys'))
  assert.equal(result.migrated, true)
  assert.equal(fs.readFileSync(path.join(root, DATA_DIR_NAME, 'keys', 'password.key'), 'utf8'), 'k')
})

test('壳层与 DEB 安装脚本共用迁移入口，不再直接拼旧目录路径', () => {
  const appDir = path.join(__dirname, '../templates/app')
  const main = fs.readFileSync(path.join(appDir, 'main.js'), 'utf8')
  assert.match(main, /migrateDataDir\(app\.getPath\('appData'\), config\.profile\)/)
  assert.doesNotMatch(main, /'dsh-offline'/)
  const postinstall = fs.readFileSync(path.join(appDir, 'deb-postinstall.sh'), 'utf8')
  assert.match(postinstall, /migrateDataDir\(process\.env\.XDG_CONFIG_HOME, config\.profile\)/)
  assert.doesNotMatch(postinstall, /"dsh-offline"/)
})
