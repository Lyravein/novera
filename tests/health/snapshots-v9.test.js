import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { checkSchema, pruneSnapshots } from '../../dist/storage/index.js'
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

function makeSnap(dir, name, ageSec) {
  const p = join(dir, name)
  writeFileSync(p, 'snap', { mode: 0o600 })
  const t = new Date(Date.now() - ageSec * 1000)
  utimesSync(p, t, t)
  return p
}

test('migration v9 adds restore_exclusions and checkSchema inspects columns, primary key, and STRICT', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = createShim(raw)
  const db = wrapBunDatabase(shim)
  try {
    db.exec('PRAGMA application_id=0x4e4f5641; PRAGMA foreign_keys=ON;')
    assert.equal(MIGRATIONS.slice(0, 9).length, 9)
    for (let i = 0; i < 9; i++) {
      db.exec(MIGRATIONS[i])
      db.run('INSERT INTO novera_migrations VALUES(?, 1000)', [i + 1])
    }
    db.exec('PRAGMA user_version=9')
    assert.equal(checkSchema(shim), 'ok')
    db.run(
      "INSERT INTO restore_exclusions(scope, content_sha256, fact, purged_at) VALUES('s', 'hash', 'fact', 1000)",
    )
    assert.equal(db.query('SELECT count(*) AS n FROM restore_exclusions').get().n, 1)

    // A non-STRICT table whose DDL merely mentions "strict" must not pass.
    db.exec('DROP TABLE restore_exclusions; CREATE TABLE restore_exclusions(' +
      'scope TEXT NOT NULL, content_sha256 TEXT NOT NULL, fact TEXT, purged_at INTEGER NOT NULL, ' +
      'strict_flag TEXT, PRIMARY KEY(scope, content_sha256))')
    assert.equal(checkSchema(shim), 'invalid schema')
  } finally {
    raw.close()
  }
})

test('pruneSnapshots does not follow a symlinked backups directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-snap-link-'))
  const external = mkdtempSync(join(tmpdir(), 'novera-snap-external-'))
  try {
    const dbFile = join(dir, 'novera.db')
    writeFileSync(dbFile, '')
    const externalPartial = join(external, 'novera.db.v1.zzz.db.partial')
    writeFileSync(externalPartial, 'partial', { mode: 0o600 })
    symlinkSync(external, join(dir, 'backups'))

    const res = pruneSnapshots(dbFile, { keepPerPrefix: 2 })
    assert.equal(res.removedPartials, 0)
    assert.equal(existsSync(externalPartial), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(external, { recursive: true, force: true })
  }
})

test('pruneSnapshots keeps bounded snapshots, removes partials, and never deletes symlinks or unrelated files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-snap-prune-'))
  try {
    const dbFile = join(dir, 'novera.db')
    writeFileSync(dbFile, '')
    const vOld = makeSnap(dir, 'novera.db.v1.aaa.db', 300)
    const vMid = makeSnap(dir, 'novera.db.v2.bbb.db', 200)
    const vNew = makeSnap(dir, 'novera.db.v3.ccc.db', 100)
    const preOld = makeSnap(dir, 'novera.db.pre-restore.111.db', 300)
    const preMid = makeSnap(dir, 'novera.db.pre-restore.222.db', 200)
    const preNew = makeSnap(dir, 'novera.db.pre-restore.333.db', 100)
    const partial = makeSnap(dir, 'novera.db.v4.ddd.db.partial', 50)
    const symlink = join(dir, 'novera.db.v0.link.db')
    symlinkSync(dbFile, symlink)
    const unrelated = join(dir, 'notes.txt')
    writeFileSync(unrelated, 'keep')

    // backups/ does not exist yet: prune must tolerate the missing directory.
    const res = pruneSnapshots(dbFile, { keepPerPrefix: 2 })
    assert.equal(res.removedSnapshots, 2)
    assert.equal(res.removedPartials, 1)
    assert.equal(existsSync(vOld), false)
    assert.equal(existsSync(preOld), false)
    assert.equal(existsSync(partial), false)
    assert.equal(existsSync(vMid), true)
    assert.equal(existsSync(vNew), true)
    assert.equal(existsSync(preMid), true)
    assert.equal(existsSync(preNew), true)
    assert.equal(existsSync(symlink), true)
    assert.equal(existsSync(unrelated), true)

    // Stale partials in backups/ are removed, unrelated files are kept.
    const backups = join(dir, 'backups')
    mkdirSync(backups, { recursive: true })
    const backupsPartial = join(backups, 'novera.db.v5.eee.db.partial')
    writeFileSync(backupsPartial, 'partial', { mode: 0o600 })
    const backupsKeep = join(backups, 'keep.txt')
    writeFileSync(backupsKeep, 'keep')
    const vStale = makeSnap(dir, 'novera.db.v5.eee.db', 400)

    const res2 = pruneSnapshots(dbFile, { keepPerPrefix: -1 })
    assert.equal(res2.removedSnapshots, 1)
    assert.equal(res2.removedPartials, 1)
    assert.equal(existsSync(vStale), false)
    assert.equal(existsSync(backupsPartial), false)
    assert.equal(existsSync(backupsKeep), true)
    assert.equal(existsSync(vMid), true)
    assert.equal(existsSync(vNew), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V10 validates the full trace schema, preserves V9 evidence and rolls back cleanly', () => {
  const raw = new DatabaseSync(':memory:')
  const db = createShim(raw)
  try {
    assert.equal(MIGRATIONS.length, 11)
    raw.exec('PRAGMA application_id=0x4e4f5641; PRAGMA foreign_keys=ON;')
    for (const [i, sql] of MIGRATIONS.slice(0, 9).entries()) {
      raw.exec(sql)
      db.run('INSERT INTO novera_migrations VALUES(?,1000)', [i + 1])
    }
    raw.exec(`PRAGMA user_version=9; INSERT INTO memories VALUES(1,'s','f',1,'cedar',1);
      INSERT INTO observations VALUES('s','o','t'); INSERT INTO evidence VALUES('s','o',1);
      INSERT INTO restore_exclusions VALUES('s','h','f',1)`)
    assert.equal(checkSchema(db), 'ok')
    const ledger = 'INSERT INTO novera_migrations VALUES(10, unixepoch()); PRAGMA user_version=10'
    for (const [target, replacement] of [[' STRICT', ''], ['ON DELETE CASCADE', ''],
      ['PRIMARY KEY(event_id, surface, opaque_id)', 'PRIMARY KEY(event_id, opaque_id)'],
      ['filtered_revision', 'other'], ['created_at DESC', 'created_at ASC'], ['budget_tokens', 'other_budget']]) {
      raw.exec('BEGIN')
      raw.exec(MIGRATIONS[9].replace(target, replacement))
      raw.exec(ledger)
      assert.equal(checkSchema(db), 'invalid schema', target)
      raw.exec('ROLLBACK')
      assert.equal(checkSchema(db), 'ok')
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 9)
    }
    raw.exec(MIGRATIONS[9])
    raw.exec(ledger)
    assert.equal(checkSchema(db), 'ok')
    raw.exec('INSERT INTO novera_migrations VALUES (11, unixepoch()); PRAGMA user_version=11')
    raw.exec(MIGRATIONS[10])
    assert.equal(checkSchema(db), 'ok')
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(raw.prepare("SELECT count(*) n FROM evidence JOIN memory_fts ON memory_fts.rowid=memory WHERE memory_fts MATCH 'cedar'").get().n, 1)
    assert.equal(raw.prepare('SELECT count(*) n FROM restore_exclusions').get().n, 1)
    raw.exec('DROP INDEX admission_events_scope_created')
    assert.equal(checkSchema(db), 'invalid schema')
  } finally { raw.close() }
})
