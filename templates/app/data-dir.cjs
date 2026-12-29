'use strict'

// 应用私有数据目录：旧版为 <root>/dsh-offline/<segments>，现改为 <root>/DeepSeek Harness/<segments>。
// 与官方桌面（%APPDATA%/@deepseek-ai/dsh-desktop）分开存放。
// 迁移只做整体重命名；失败（如旧版应用占用文件）时本次继续使用旧目录，下次启动重试。

const fs = require('node:fs')
const path = require('node:path')

const DATA_DIR_NAME = 'DeepSeek Harness'
const LEGACY_DIR_NAME = 'dsh-offline'

function hasContent(dir) {
  try {
    return fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

// root 为 appData / XDG_DATA_HOME 等根目录，segments 为 profile 名或 keys。
// 返回实际应使用的目录，migrated 表示本次完成了迁移，from 为被迁移的旧目录，error 为迁移失败原因。
function migrateDataDir(root, ...segments) {
  const legacyRoot = path.join(root, LEGACY_DIR_NAME)
  const dataRoot = path.join(root, DATA_DIR_NAME)
  const legacy = path.join(legacyRoot, ...segments)
  const target = path.join(dataRoot, ...segments)
  if (!fs.existsSync(legacy)) return { dir: target, migrated: false }
  // 新目录已有内容说明已迁移或新版已写入，不再覆盖。
  if (hasContent(target)) return { dir: target, migrated: false }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    if (fs.existsSync(target)) fs.rmdirSync(target) // 空目录占位（如安装阶段预创建）
    fs.renameSync(legacy, target)
    // 同一根下可能还有其他 profile 或 keys，旧根目录空了才清理。
    try {
      fs.rmdirSync(legacyRoot)
    } catch { /* 保留非空旧根目录 */ }
    return { dir: target, migrated: true, from: legacy }
  } catch (error) {
    return { dir: legacy, migrated: false, error }
  }
}

module.exports = { DATA_DIR_NAME, LEGACY_DIR_NAME, migrateDataDir }
