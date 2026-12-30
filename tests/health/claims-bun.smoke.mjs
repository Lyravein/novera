import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createClaimsStore } from '../../dist/storage/claims-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { scopedMemory } from '../../dist/storage/memory.js'
const db = new Database(':memory:')
try {
  db.exec('PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) db.exec(sql)
  const scope = randomUUID()
  const claims = createClaimsStore(wrapBunDatabase(db))
  const owner = createPrivateStore(db)
  claims.assertStructuredClaim(scope, { typedKey: 'claim:runner', value: 'pytest' })
  const probe = revision => scopedMemory(db)(scope).prepare({ origin: 'verified-project', owner: scope,
    source: randomUUID(), task: randomUUID(), revision, facts: { runner: 'vitest' } })()
  probe(1)
  assert.equal(owner.getByFact(scope, 'runner').status, 'conflicted')
  assert.equal(owner.getByFact(scope, 'assert:claim:runner').status, 'conflicted')
  assert.equal(owner.searchTerms(scope, ['runner'], { limit: 10 }).length, 0)
  claims.resolveConflict(scope, 'claim:runner', 'keep_user')
  probe(2)
  assert.equal(owner.getByFact(scope, 'assert:claim:runner').userOverride, true)
  assert.equal(owner.getByFact(scope, 'runner').status, 'retired')
  claims.unpinUserOverride(scope, 'claim:runner')
  assert.equal(owner.getByFact(scope, 'runner').status, 'conflicted')
  assert.equal(db.query('PRAGMA foreign_key_check').all().length, 0)
  console.log('PASS: typed conflicts, owner pinning, retrieval filtering, and evidence integrity')
} finally { db.close() }
