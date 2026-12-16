import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { checkSchema, runWithMaintenanceTimeout } from '../../dist/storage/index.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

function createShim(raw) {
  return {
    query: (sql) => {
      const s = raw.prepare(sql)
      return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) }
    },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
}

test('migration v8 backfills explicit automatic skill_settings, checkSchema inspects columns/CHECKs, and timeout restores busy_timeout=50', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = createShim(raw)
  const db = wrapBunDatabase(shim)
  db.exec('PRAGMA application_id=0x4e4f5641; PRAGMA foreign_keys=ON;')
  for (let i = 0; i < 7; i++) {
    db.exec(MIGRATIONS[i])
    db.run('INSERT INTO novera_migrations VALUES(?, 1000)', [i + 1])
  }
  db.exec('PRAGMA user_version=7')
  const projA = '11111111-1111-4111-8111-111111111111'
  const projB = '22222222-2222-4222-8222-222222222222'
  db.run(
    "INSERT INTO projects(id, host_project_id, canonical_root, directory, created_at) VALUES(?, 'h1', '/tmp/a', '/tmp/a', 1000)",
    [projA],
  )
  db.run(
    "INSERT INTO projects(id, host_project_id, canonical_root, directory, created_at) VALUES(?, 'h2', '/tmp/b', '/tmp/b', 1000)",
    [projB],
  )
  // projB already had explicit manual mode; v8 must preserve it via INSERT OR IGNORE.
  db.run("INSERT INTO skill_settings(scope, evolution_mode, updated_at) VALUES(?, 'manual', 1000)", [projB])

  // Apply v8
  assert.equal(MIGRATIONS.length, 8)
  db.exec(MIGRATIONS[7])
  db.run('INSERT INTO novera_migrations VALUES(8, 2000)')
  db.exec('PRAGMA user_version=8')

  assert.equal(checkSchema(shim), 'ok')
  const rowA = db.query('SELECT evolution_mode FROM skill_settings WHERE scope=?').get(projA)
  const rowB = db.query('SELECT evolution_mode FROM skill_settings WHERE scope=?').get(projB)
  assert.equal(rowA?.evolution_mode, 'automatic')
  assert.equal(rowB?.evolution_mode, 'manual')

  // Timeout scoping (both normal return and exception path restore busy_timeout=50)
  db.exec('PRAGMA busy_timeout=50')
  let inside = 0
  runWithMaintenanceTimeout(shim, () => {
    inside = db.query('PRAGMA busy_timeout').get().timeout
  })
  assert.equal(inside, 2000)
  assert.equal(db.query('PRAGMA busy_timeout').get().timeout, 50)

  assert.throws(() =>
    runWithMaintenanceTimeout(shim, () => {
      assert.equal(db.query('PRAGMA busy_timeout').get().timeout, 2000)
      throw new Error('boom')
    }),
  )
  assert.equal(db.query('PRAGMA busy_timeout').get().timeout, 50)

  // Corrupt CHECK constraint on memory_meta -> checkSchema must detect invalid schema
  db.exec('DROP TABLE memory_meta; CREATE TABLE memory_meta(scope TEXT, fact TEXT, kind TEXT, origin TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(scope,fact)) STRICT')
  assert.equal(checkSchema(shim), 'invalid schema')

  // Missing column on novera_meta -> checkSchema must detect invalid schema
  db.exec('DROP TABLE novera_meta; CREATE TABLE novera_meta(key TEXT PRIMARY KEY) STRICT')
  assert.equal(checkSchema(shim), 'invalid schema')
  raw.close()
})
