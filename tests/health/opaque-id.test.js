import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { deriveOpaqueMemoryId } from '../../dist/storage/opaque-id.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const scope = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'novera-opaque-id-'))
  const db = new DatabaseSync(join(root, 'novera.db'))
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) db.exec(sql)
  const shim = {
    query: (sql) => db.prepare(sql),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    exec: (sql) => db.exec(sql),
    transaction: (fn) => ({
      immediate() {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          db.exec('COMMIT')
          return result
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    }),
  }
  return { store: createPrivateStore(shim), shim }
}

test('opaque IDs depend only on scope, fact and revision with NUL separators', () => {
  const id = deriveOpaqueMemoryId(scope, 'mem:abc', 1)
  assert.equal(id, 'm_1ecf4fc598')
  assert.equal(id, deriveOpaqueMemoryId(scope, 'mem:abc', 1))
  assert.notEqual(id, deriveOpaqueMemoryId(scope, 'mem:abc', 2))
  assert.notEqual(id, deriveOpaqueMemoryId(scope, 'mem:def', 1))
  assert.notEqual(id, deriveOpaqueMemoryId(other, 'mem:abc', 1))
})

test('all private reads agree with remember and edit for the active revision', (t) => {
  const { store } = fixture(t)
  function check(item) {
    assert.equal(item.opaqueId, deriveOpaqueMemoryId(scope, item.fact, item.revision))
    assert.deepEqual(store.list(scope, { limit: 10, offset: 0 }).items, [item])
    assert.deepEqual(store.search(scope, 'fixture', { limit: 10 }), [item])
    assert.deepEqual(store.searchTerms(scope, ['fixture'], { limit: 10 }), [item])
    assert.deepEqual(store.getByFact(scope, item.fact), item)
    assert.deepEqual(store.resolveByOpaqueId(scope, item.opaqueId), item)
  }
  const first = store.runImmediate(() => store.remember(scope, { kind: 'note', body: 'First fixture' }))
  check(first)
  const edited = store.runImmediate(() => store.edit(scope, first.fact, 'Edited fixture', 1234, { redactPrevious: false }))
  check(edited)
  assert.notEqual(edited.opaqueId, first.opaqueId)
  assert.equal(store.resolveByOpaqueId(scope, first.opaqueId), undefined)
})

test('reusing the deleted maximum rowid cannot redirect an old lookup', (t) => {
  const { store } = fixture(t)
  const first = store.runImmediate(() => store.remember(scope, { kind: 'note', body: 'First fixture' }))
  assert.ok(store.runImmediate(() => store.forget(scope, first.fact)))
  const next = store.runImmediate(() => store.remember(scope, { kind: 'note', body: 'Next fixture' }))
  assert.equal(next.id, first.id)
  assert.match(next.opaqueId, /^m_[0-9a-f]{10}$/)
  assert.notEqual(next.opaqueId, first.opaqueId)
  assert.equal(store.resolveByOpaqueId(scope, first.opaqueId), undefined)
  assert.equal(store.resolveByOpaqueId(other, next.opaqueId), undefined)
  assert.throws(() => store.resolveByOpaqueId('invalid', next.opaqueId), /Invalid scope/)
})

test('batch lookup scans once and omits invalid and ambiguous IDs', (t) => {
  const { store, shim } = fixture(t)
  const [a, b] = store.runImmediate(() => ['First', 'Second'].map((body) => store.remember(scope, { kind: 'note', body })))
  const query = t.mock.method(shim, 'query')
  assert.equal(store.resolveByOpaqueId(scope, 'm_12'), undefined)
  assert.equal(store.resolveByOpaqueId(scope, [a.opaqueId]), undefined)
  assert.equal(query.mock.callCount(), 0)
  const page = store.resolveByOpaqueIds(scope, [a.opaqueId, b.opaqueId, a.opaqueId, 'invalid'])
  assert.deepEqual(page, new Map([[a.opaqueId, a], [b.opaqueId, b]]))
  assert.equal(query.mock.callCount(), 1)
  // Simulate multiple matching active rows without weakening the database constraints.
  query.mock.mockImplementation(() => ({ all: () => [a, a, a] }))
  assert.equal(store.resolveByOpaqueId(scope, a.opaqueId), undefined)
})
