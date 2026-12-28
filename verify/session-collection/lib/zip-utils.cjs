'use strict'

// 解析 ZIP（中央目录 + 单条目解压），用于验证 /api/session.export 返回的归档。
const zlib = require('node:zlib')

function findEndOfCentralDirectory(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new Error('ZIP: end of central directory not found')
}

function listEntries(buf) {
  const eocd = findEndOfCentralDirectory(buf)
  const count = buf.readUInt16LE(eocd + 10)
  const offset = buf.readUInt32LE(eocd + 16)
  const entries = []
  let pos = offset
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP: bad central directory record at ' + pos)
    const method = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const uncompressedSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen)
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset })
    pos += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function extractEntry(buf, entry) {
  const pos = entry.localOffset
  if (buf.readUInt32LE(pos) !== 0x04034b50) throw new Error('ZIP: bad local header for ' + entry.name)
  const nameLen = buf.readUInt16LE(pos + 26)
  const extraLen = buf.readUInt16LE(pos + 28)
  const start = pos + 30 + nameLen + extraLen
  const data = buf.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(data)
  if (entry.method === 8) return zlib.inflateRawSync(data)
  throw new Error('ZIP: unsupported compression method ' + entry.method)
}

module.exports = { listEntries, extractEntry }
