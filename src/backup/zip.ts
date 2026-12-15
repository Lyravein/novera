import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
export const MAX_ENTRY_COUNT = 128
export const MAX_ENTRY_BYTES = 4 * 1024 * 1024
export const MAX_TOTAL_BYTES = 16 * 1024 * 1024

const LOCAL_HEADER_SIG = 0x04034b50
const CENTRAL_HEADER_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const SAFE_ENTRY_RE = /^[a-zA-Z0-9._/-]{1,200}$/

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function isSafeEntryName(name: string): boolean {
  if (!SAFE_ENTRY_RE.test(name)) return false
  if (name.startsWith('/') || name.endsWith('/')) return false
  if (name.includes('\\') || name.includes('//')) return false
  const segments = name.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false
  }
  return true
}

export function writeZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Buffer {
  if (entries.length > MAX_ENTRY_COUNT) throw new Error('Too many ZIP entries')
  const seen = new Set<string>()
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  let totalUncompressed = 0
  for (const entry of sorted) {
    if (!isSafeEntryName(entry.name)) throw new Error('Unsafe ZIP entry name')
    if (seen.has(entry.name)) throw new Error('Duplicate ZIP entry name')
    if (entry.data.length > MAX_ENTRY_BYTES) throw new Error('ZIP entry exceeds size limit')
    totalUncompressed += entry.data.length
    if (totalUncompressed > MAX_TOTAL_BYTES) throw new Error('Total ZIP size exceeds limit')
    seen.add(entry.name)
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.data)
    const crc = crc32(raw)
    let method = 0
    let payload = raw
    if (raw.length > 0) {
      const deflated = deflateRawSync(raw)
      if (deflated.length < raw.length) {
        method = 8
        payload = deflated
      }
    }

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(CENTRAL_HEADER_SIG, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // UNIX + 2.0
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    localParts.push(local, payload)
    centralParts.push(central)
    offset += local.length + payload.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(sorted.length, 8)
  eocd.writeUInt16LE(sorted.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  const out = Buffer.concat([...localParts, centralDir, eocd])
  if (out.length > MAX_ARCHIVE_BYTES) throw new Error('Archive exceeds size limit')
  return out
}

export function readZip(archive: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.isBuffer(archive) ? archive : Buffer.from(archive)
  if (buf.length < 22 || buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error('Invalid archive size')
  }

  const minOffset = Math.max(0, buf.length - 65_557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) throw new Error('Missing EOCD')

  const diskNo = buf.readUInt16LE(eocdOffset + 4)
  const cdDisk = buf.readUInt16LE(eocdOffset + 6)
  const diskEntries = buf.readUInt16LE(eocdOffset + 8)
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error('Unsupported multi-disk archive')
  }
  if (totalEntries > MAX_ENTRY_COUNT) {
    throw new Error('Too many archive entries')
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt central directory bounds')
  }

  const result = new Map<string, Buffer>()
  let cursor = cdOffset
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) throw new Error('Truncated central directory')
    if (buf.readUInt32LE(cursor) !== CENTRAL_HEADER_SIG) throw new Error('Invalid central header')

    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const externalAttr = buf.readUInt32LE(cursor + 38)
    const localOffset = buf.readUInt32LE(cursor + 42)

    if ((flags & 0x01) !== 0) throw new Error('Encrypted entries are not supported')
    if (method !== 0 && method !== 8) throw new Error('Unsupported compression method')
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) throw new Error('Symlinks are not permitted')
    if (uncompSize > MAX_ENTRY_BYTES) throw new Error('Entry exceeds size limit')
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error('Truncated central entry metadata')
    }

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    if (!isSafeEntryName(name)) throw new Error('Unsafe entry name')
    if (result.has(name)) throw new Error('Duplicate entry name')
    cursor += 46 + nameLen + extraLen + commentLen

    if (localOffset + 30 > cdOffset) throw new Error('Invalid local header offset')
    if (buf.readUInt32LE(localOffset) !== LOCAL_HEADER_SIG) throw new Error('Invalid local header')
    const localMethod = buf.readUInt16LE(localOffset + 8)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    if (localMethod !== method || dataStart + compSize > cdOffset) {
      throw new Error('Corrupt local entry bounds')
    }
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8')
    if (localName !== name) throw new Error('Mismatched local entry name')

    const compressed = buf.subarray(dataStart, dataStart + compSize)
    let output: Buffer
    if (method === 0) {
      if (compSize !== uncompSize) throw new Error('Corrupt stored entry size')
      output = Buffer.from(compressed)
    } else {
      output = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES })
      if (output.length !== uncompSize) throw new Error('Uncompressed size mismatch')
    }

    if (crc32(output) !== expectedCrc) throw new Error('CRC-32 mismatch')
    totalUncompressed += output.length
    if (totalUncompressed > MAX_TOTAL_BYTES) throw new Error('Total archive size exceeds limit')
    result.set(name, output)
  }

  if (cursor !== cdOffset + cdSize) throw new Error('Trailing central directory bytes')
  return result
}
