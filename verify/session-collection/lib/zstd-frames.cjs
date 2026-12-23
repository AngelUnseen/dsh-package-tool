'use strict'

// DSH v4 会话文件由多个连续追加的 Zstandard 帧组成（每批事件一帧，含校验和）。
// Node 的 zlib.zstdDecompressSync 只解第一帧，这里按帧头/块头切帧后逐帧解压。
const zlib = require('node:zlib')

const ZSTD_MAGIC = 0xfd2fb528

function frameEnd(buf, start) {
  if (buf.length - start < 5) throw new Error('truncated zstd frame at ' + start)
  if (buf.readUInt32LE(start) !== ZSTD_MAGIC) {
    throw new Error('bad zstd magic at ' + start + ': 0x' + buf.readUInt32LE(start).toString(16))
  }
  let pos = start + 4
  const desc = buf[pos++]
  const fcsFlag = desc >> 6
  const singleSegment = (desc >> 5) & 1
  const checksum = (desc >> 2) & 1
  const dictFlag = desc & 3
  if (!singleSegment) pos += 1
  pos += [0, 1, 2, 4][dictFlag]
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  for (;;) {
    if (pos + 3 > buf.length) throw new Error('truncated zstd block header at ' + pos)
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16)
    pos += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    if (type === 3) throw new Error('reserved zstd block type at ' + pos)
    pos += type === 1 ? 1 : size
    if (pos > buf.length) throw new Error('truncated zstd block payload at ' + pos)
    if (last) break
  }
  if (checksum) pos += 4
  if (pos > buf.length) throw new Error('truncated zstd checksum at ' + pos)
  return pos
}

function scanFrames(buf) {
  const frames = []
  let pos = 0
  while (pos < buf.length) {
    const end = frameEnd(buf, pos)
    frames.push(buf.subarray(pos, end))
    pos = end
  }
  return frames
}

function decodeFirstFrame(buf) {
  const end = frameEnd(buf, 0)
  return zlib.zstdDecompressSync(buf.subarray(0, end))
}

function decodeAll(buf) {
  const frames = scanFrames(buf)
  return Buffer.concat(frames.map(frame => zlib.zstdDecompressSync(frame)))
}

module.exports = { scanFrames, decodeFirstFrame, decodeAll }
