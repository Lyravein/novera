import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { isSafeEntryName, MAX_ENTRY_BYTES, readZip, writeZip } from '../../dist/backup/zip.js'

test('writeZip and readZip round-trip valid entries with store and deflate', () => {
  const entries = [
    { name: 'manifest.json', data: Buffer.from('{"ok":true}', 'utf8') },
    { name: 'memory/memories.jsonl', data: Buffer.from('Prefer concise diffs.\n'.repeat(50), 'utf8') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ]
  const archive = writeZip(entries)
  const parsed = readZip(archive)
  assert.equal(parsed.size, 3)
  for (const e of entries) {
    assert.deepEqual(parsed.get(e.name), e.data)
  }
})

test('zip reader rejects zip-slip, duplicates, CRC corruption, truncation, trailing data, and zip bombs', () => {
  assert.equal(isSafeEntryName('../escape.json'), false)
  assert.equal(isSafeEntryName('/abs.json'), false)
  assert.equal(isSafeEntryName('a\\b.json'), false)
  assert.equal(isSafeEntryName('a//b.json'), false)
  assert.equal(isSafeEntryName('memory/memories.jsonl'), true)

  assert.throws(() => writeZip([{ name: '../escape.json', data: Buffer.from('x') }]))
  assert.throws(() => writeZip([
    { name: 'a.json', data: Buffer.from('1') },
    { name: 'a.json', data: Buffer.from('2') },
  ]))

  const valid = writeZip([{ name: 'manifest.json', data: Buffer.from('{"archiveVersion":1}', 'utf8') }])

  // Corrupt payload byte -> CRC-32 mismatch
  const corruptCrc = Buffer.from(valid)
  corruptCrc[35] ^= 0xff
  assert.throws(() => readZip(corruptCrc))

  // Truncated archive
  assert.throws(() => readZip(valid.subarray(0, valid.length - 5)))

  // Trailing garbage after EOCD
  assert.throws(() => readZip(Buffer.concat([valid, Buffer.from('garbage')])))

  // Corrupt entry name inside central directory to zip-slip
  const slip = writeZip([{ name: 'aa/escape.json', data: Buffer.from('x') }])
  const idx = slip.lastIndexOf(Buffer.from('aa/escape.json'))
  assert.ok(idx > 0)
  slip[idx] = '.'.charCodeAt(0)
  slip[idx + 1] = '.'.charCodeAt(0)
  assert.throws(() => readZip(slip))

  // Zip bomb: compressed payload claiming huge uncompressed size > MAX_ENTRY_BYTES
  const huge = Buffer.alloc(MAX_ENTRY_BYTES + 1024, 0x41)
  const deflatedHuge = deflateRawSync(huge)
  const nameBuf = Buffer.from('bomb.txt', 'utf8')
  const local = Buffer.alloc(30 + nameBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(deflatedHuge.length, 18)
  local.writeUInt32LE(huge.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(local, 30)
  const cdOffset = local.length + deflatedHuge.length
  const central = Buffer.alloc(46 + nameBuf.length)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(deflatedHuge.length, 20)
  central.writeUInt32LE(huge.length, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt32LE(0, 42)
  nameBuf.copy(central, 46)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  assert.throws(() => readZip(Buffer.concat([local, deflatedHuge, central, eocd])))

  // writeZip enforces MAX_ENTRY_BYTES
  assert.throws(() => writeZip([{ name: 'too-big.bin', data: Buffer.alloc(MAX_ENTRY_BYTES + 1) }]))
})
