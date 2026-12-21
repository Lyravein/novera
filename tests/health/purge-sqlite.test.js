import assert from 'node:assert/strict'
import { createHash, randomUUID as uuid } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import {
  getLastPurgeAt,
  isWalTruncatePending,
  normalizeBodyHash,
  purgeFtsShadowTables,
  setLastPurgeAt,
  tryTruncateWal,
} from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const CANARY = 'CANARY_EDIT_SECRET_1'

function makeFileDb(file, migrate = true) {
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
  if (migrate) {
    for (const sql of MIGRATIONS) raw.exec(sql)
  }
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...params) => stmt.get(...params), all: (...params) => stmt.all(...params) }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  return { raw, shim, db: wrapBunDatabase(shim) }
}

function scanRaw(dir, needles) {
  const hits = []
  for (const suffix of ['', '-wal']) {
    const file = join(dir, `test.db${suffix}`)
    if (!existsSync(file)) continue
    const bytes = readFileSync(file)
    for (const needle of needles) {
      if (bytes.includes(needle)) hits.push({ file: file.slice(dir.length + 1), needle })
    }
  }
  return hits
}

function canaryNeedles() {
  return [CANARY, CANARY.toLowerCase()]
}

test('edit redacts prior revisions from memories and memory_fts_content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-edit-'))
  const { raw, shim } = makeFileDb(join(dir, 'test.db'))
  try {
    const store = createPrivateStore(shim)
    const scope = uuid()
    const item = store.remember(scope, { kind: 'note', body: CANARY }, 1000)
    const updated = store.edit(scope, item.fact, 'Safe redacted text', 2000)
    assert.equal(updated?.revision, 2)

    const rows = raw.prepare(
      'SELECT body, active FROM memories WHERE scope=? AND fact=? ORDER BY revision',
    ).all(scope, item.fact).map((row) => ({ ...row }))
    assert.deepEqual(rows, [{ body: 'Safe redacted text', active: 1 }])

    const ftsRows = raw.prepare('SELECT c0 FROM memory_fts_content').all()
    assert.equal(JSON.stringify(ftsRows).includes(CANARY), false)
    assert.equal(JSON.stringify(ftsRows).includes('Safe redacted text'), true)
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('edit with redactPrevious false keeps the prior inactive revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-edit-keep-'))
  const { raw, shim } = makeFileDb(join(dir, 'test.db'))
  try {
    const store = createPrivateStore(shim)
    const scope = uuid()
    const item = store.remember(scope, { kind: 'note', body: 'Keep previous body' }, 1000)
    store.edit(scope, item.fact, 'Next body', 2000, { redactPrevious: false })

    const rows = raw.prepare(
      'SELECT body, active FROM memories WHERE scope=? AND fact=? ORDER BY revision',
    ).all(scope, item.fact).map((row) => ({ ...row }))
    assert.deepEqual(rows, [
      { body: 'Keep previous body', active: 0 },
      { body: 'Next body', active: 1 },
    ])
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('purgeFtsShadowTables scrubs deleted FTS canary bytes in secure-delete and rebuild paths', () => {
  for (const forceRebuild of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'novera-purge-fts-'))
    const file = join(dir, 'test.db')
    const { raw, shim, db } = makeFileDb(file)
    try {
      raw.exec('PRAGMA secure_delete=ON;')
      const body = `hello ${CANARY.toLowerCase()} world`
      raw.prepare('INSERT INTO memory_fts(rowid, body) VALUES(?,?)').run(1, body)
      raw.prepare('INSERT INTO memory_fts(rowid, body) VALUES(?,?)').run(2, 'kept safe text')
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      raw.prepare('DELETE FROM memory_fts WHERE rowid=?').run(1)

      const target = forceRebuild
        ? {
            ...db,
            run(sql, params) {
              if (sql.includes("'secure-delete'")) throw new Error('unsupported')
              return db.run(sql, params)
            },
          }
        : db
      const result = purgeFtsShadowTables(target)
      assert.equal(result.mode, forceRebuild ? 'rebuild' : 'secure-delete')
      const wal = tryTruncateWal(target)
      assert.equal(wal.walPending, false)
      assert.deepEqual(scanRaw(dir, canaryNeedles()), [])
    } finally {
      raw.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('tryTruncateWal reports walPending while a reader blocks checkpoint and clears it after', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-wal-'))
  const file = join(dir, 'test.db')
  const { raw, shim, db } = makeFileDb(file)
  let reader
  try {
    const readerConn = new DatabaseSync(file)
    reader = readerConn
    reader.exec('BEGIN; SELECT count(*) FROM novera_meta;')
    shim.run('INSERT INTO novera_meta(key, value) VALUES(?, ?)', ['probe', '1'])

    assert.deepEqual(tryTruncateWal(db), { walPending: true })
    assert.equal(isWalTruncatePending(db), true)

    reader.exec('COMMIT')
    reader.close()
    reader = undefined

    assert.deepEqual(tryTruncateWal(db), { walPending: false })
    assert.equal(isWalTruncatePending(db), false)
  } finally {
    reader?.close()
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('forget + purge + wal truncate leaves no canary bytes in db or wal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-scan-'))
  const file = join(dir, 'test.db')
  const { raw, shim, db } = makeFileDb(file)
  try {
    const store = createPrivateStore(shim)
    const scope = uuid()
    const item = store.remember(scope, { kind: 'note', body: CANARY }, 1000)
    store.edit(scope, item.fact, 'Redacted replacement', 2000)
    assert.equal(store.forget(scope, item.fact), true)
    assert.equal(store.getByFact(scope, item.fact), undefined)

    purgeFtsShadowTables(db)
    assert.deepEqual(tryTruncateWal(db), { walPending: false })
    assert.deepEqual(scanRaw(dir, canaryNeedles()), [])

    const rows = raw.prepare('SELECT count(*) AS count FROM memories WHERE scope=?').get(scope)
    assert.equal(rows.count, 0)
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeBodyHash trims and collapses whitespace; last purge timestamp round-trips', () => {
  const normalized = normalizeBodyHash('  hello\n\t  world  ')
  assert.equal(normalized, normalizeBodyHash('hello world'))
  assert.equal(normalized, createHash('sha256').update('hello world').digest('hex'))
  assert.notEqual(normalized, normalizeBodyHash('hello worlds'))

  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-meta-'))
  const { raw, shim, db } = makeFileDb(join(dir, 'test.db'))
  try {
    assert.equal(getLastPurgeAt(db), 0)
    setLastPurgeAt(db, 123456789)
    assert.equal(getLastPurgeAt(db), 123456789)
    shim.run("UPDATE novera_meta SET value='not-a-number' WHERE key='last_purge_at'")
    assert.equal(getLastPurgeAt(db), 0)
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scopedMemory prepare preserves evidence and deletes superseded inactive bodies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-prepare-'))
  const { raw, shim } = makeFileDb(join(dir, 'test.db'))
  try {
    const scope = uuid()
    const memory = scopedMemory(shim)(scope)
    const source1 = uuid()
    const source2 = uuid()

    const first = memory.prepare({
      origin: 'verified-project',
      owner: scope,
      source: source1,
      task: uuid(),
      revision: 1,
      facts: { runner: 'jest' },
    })
    assert.equal(typeof first, 'function')
    assert.equal(first(), true)

    const second = memory.prepare({
      origin: 'verified-project',
      owner: scope,
      source: source2,
      task: uuid(),
      revision: 2,
      facts: { runner: 'vitest' },
    })
    assert.equal(second(), true)

    const memories = raw.prepare(
      'SELECT body, active FROM memories WHERE scope=? AND fact=? ORDER BY revision',
    ).all(scope, 'runner').map((row) => ({ ...row }))
    assert.deepEqual(memories, [{ body: 'runner: vitest', active: 1 }])

    const activeId = raw.prepare(
      'SELECT id FROM memories WHERE scope=? AND fact=? AND active=1',
    ).get(scope, 'runner').id
    const evidence = raw.prepare(
      'SELECT source, memory FROM evidence WHERE scope=? ORDER BY source',
    ).all(scope).map((row) => ({ ...row }))
    assert.equal(evidence.length, 2)
    assert.deepEqual(new Set(evidence.map((row) => row.source)), new Set([source1, source2]))
    assert.ok(evidence.every((row) => row.memory === activeId))

    const ftsRows = raw.prepare('SELECT c0 FROM memory_fts_content').all()
    assert.equal(JSON.stringify(ftsRows).includes('runner: jest'), false)
    assert.equal(JSON.stringify(ftsRows).includes('runner: vitest'), true)
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
