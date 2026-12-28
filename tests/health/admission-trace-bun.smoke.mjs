import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'
import { admissionEvent } from './admission-fixture.js'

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
