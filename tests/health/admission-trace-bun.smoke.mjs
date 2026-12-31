import { test } from 'bun:test'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { admissionEvent } from './admission-fixture.js'

test('Bun upgrades V9 with committed WAL pages and preserves a readable V9 snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-v9-'))
  const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
  const previous = process.env[key]
  process.env[key] = root
  const dir = join(root, 'novera')
  const path = join(dir, 'novera.db')
  let old, storage, snapshot
  try {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
    old = new Database(path)
    old.exec('PRAGMA application_id=0x4e4f5641; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA foreign_keys=ON')
    for (const [i, sql] of MIGRATIONS.slice(0, 9).entries()) {
      old.exec(sql)
      old.run('INSERT INTO novera_migrations VALUES(?,1000)', [i + 1])
    }
    old.exec("PRAGMA user_version=9; INSERT INTO memories VALUES(1,'global','f',1,'cedar',1);" +
      "INSERT INTO observations VALUES('global','source','task'); INSERT INTO evidence VALUES('global','source',1);" +
      "INSERT INTO restore_exclusions VALUES('global','excluded','f',1)")
    assert.ok(statSync(path + '-wal').size > 0)
    storage = await openStorage()
    assert.equal(storage.finding, 'ok')
    const copies = readdirSync(dir).filter(name => name.startsWith('novera.db.v9.') && name.endsWith('.db'))
    assert.equal(copies.length, 1)
    const copy = join(dir, copies[0])
    if (process.platform !== 'win32') assert.equal(statSync(copy).mode & 0o777, 0o600)
    snapshot = new Database(copy, { readonly: true })
    for (const [db, version] of [[snapshot, 9], [storage.db, MIGRATIONS.length]]) {
      assert.equal(db.query('PRAGMA user_version').get().user_version, version)
      assert.equal(db.query('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), [])
      assert.equal(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name='admission_events'").get().n, Number(version >= 10))
      assert.equal(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name='memory_claims'").get().n, Number(version >= 11))
      assert.equal(db.query("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH 'cedar'").get().n, 1)
      assert.equal(db.query('SELECT source FROM evidence').get().source, 'source')
      assert.equal(db.query('SELECT content_sha256 FROM restore_exclusions').get().content_sha256, 'excluded')
    }
  } finally {
    snapshot?.close()
    storage?.close()
    old?.close()
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('real Bun storage keeps only the newest 5000 per owner, cascades and prunes expired decisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-admission-'))
  const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
  const previous = process.env[key]
  process.env[key] = root
  let storage
  try {
    storage = await openStorage()
    assert.equal(storage.finding, 'ok')
    const { db, admission, privateStore } = storage
    const scope = randomUUID(), other = randomUUID(), now = Date.now()
    const item = privateStore.remember(scope, { kind: 'note', body: 'Test marker' })
    const fresh = Array.from({ length: 5001 }, (_, i) => ({ ...admissionEvent(scope, item), createdAt: now - i }))
    db.runImmediate(() => {
      assert.equal(admission.recordBatch(fresh), 5001)
      assert.equal(admission.recordBatch([admissionEvent(other)]), 1)
      assert.equal(admission.pruneRetention(scope, now), 1)
    })
    assert.deepEqual(admission.listRecent(scope), fresh.slice(0, 10))
    assert.equal(db.query('SELECT count(*) AS n FROM admission_items').get().n, 5000)
    const old = { ...admissionEvent(other), createdAt: now - 14 * 86400000 - 1 }
    admission.recordBatch([old])
    assert.equal(admission.pruneRetention(other, now), 1)
    assert.equal(admission.listRecent(other).length, 1)
    assert.equal(admission.purgeByFact(scope, item.fact), 5000)
    assert.equal(admission.listRecent(scope).length, 0)
    assert.equal(admission.listRecent(other).length, 1)
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), [])
  } finally {
    storage?.close()
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('owner reads real pending and flushed SQLite decisions without writing and forget clears both', async () => {
  const { createServerApprovals } = await import('../../dist/privacy/server-approvals.js')
  const { createAdmissionTraceBuffer } = await import('../../dist/retrieval/admission-trace.js')
  const root = mkdtempSync(join(tmpdir(), 'novera-owner-'))
  const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
  const before = process.env[key]
  process.env[key] = root
  let storage
  try {
    storage = await openStorage()
    assert.equal(storage.finding, 'ok')
    const scope = randomUUID()
    const traceBuffer = createAdmissionTraceBuffer(storage.admission)
    const service = createServerApprovals(storage, { traceBuffer })
    const viewer = { viewerId: 'owner', channelId: 'owner-channel' }
    service.registerChannel(viewer.channelId)
    const read = () => service.readAdmission(viewer, scope, { scopeKind: 'project' }).data.events
    const item = storage.privateStore.remember(scope, { kind: 'note', body: 'Synthetic owner check' })
    traceBuffer.push(admissionEvent(scope, item))
    const changes = () => storage.db.query('SELECT total_changes() AS n').get().n
    const saved = changes()
    assert.equal(read()[0].pending, true)
    assert.equal(read()[0].items[0].kind, 'note')
    assert.equal(changes(), saved)
    assert.equal(traceBuffer.flush(storage.db.runImmediate), 1)
    assert.deepEqual(read().map(e => e.pending), [false])
    traceBuffer.push(admissionEvent(scope, item))
    storage.db.runImmediate(() => storage.privateStore.forget(scope, item.fact))
    assert.deepEqual(read(), [])
    assert.equal(traceBuffer.flush(storage.db.runImmediate), 0)
    assert.deepEqual(read(), [])
  } finally {
    storage?.close()
    if (before === undefined) delete process.env[key]
    else process.env[key] = before
    rmSync(root, { recursive: true, force: true })
  }
})
