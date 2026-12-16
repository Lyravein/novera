import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { checkImportBoundaries } from '../../scripts/check-boundaries.mjs'
import { wrapBunDatabase } from '../../dist/storage/db.js'

test('wrapBunDatabase exposes SqliteDb query/run/exec/runImmediate contract', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p) }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, {
      immediate: () => {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const res = fn()
          raw.exec('COMMIT')
          return res
        } catch (err) {
          raw.exec('ROLLBACK')
          throw err
        }
      },
    }),
  }
  const db = wrapBunDatabase(shim)
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT')
  const ins = db.runImmediate(() => db.run('INSERT INTO t(name) VALUES(?)', ['alpha']))
  assert.equal(ins.changes, 1)
  assert.equal(db.query('SELECT name FROM t WHERE id=?').get(1)?.name, 'alpha')
  assert.deepEqual(db.query('SELECT name FROM t ORDER BY id').all().map((r) => r.name), ['alpha'])

  assert.throws(() => {
    db.runImmediate(() => {
      db.run('INSERT INTO t(name) VALUES(?)', ['beta'])
      throw new Error('rollback')
    })
  }, /rollback/)
  assert.equal(db.query('SELECT count(*) AS c FROM t').get()?.c, 1)
  raw.close()
})

test('checkImportBoundaries rejects @opencode and unallowlisted bun:sqlite imports in domain modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-bound-'))
  try {
    mkdirSync(join(root, 'src', 'storage'), { recursive: true })
    mkdirSync(join(root, 'src', 'diagnostics'), { recursive: true })
    mkdirSync(join(root, 'src', 'adapters', 'opencode'), { recursive: true })
    mkdirSync(join(root, 'src', 'ui'), { recursive: true })
    mkdirSync(join(root, 'src', 'gui'), { recursive: true })

    writeFileSync(join(root, 'src', 'storage', 'bad.ts'), "import type { Plugin } from '@opencode/plugin'\n")
    writeFileSync(join(root, 'src', 'storage', 'new-store.ts'), "import { Database } from 'bun:sqlite'\n")
    writeFileSync(join(root, 'src', 'storage', 'index.ts'), "const { Database } = await import('bun:sqlite')\n")
    writeFileSync(join(root, 'src', 'storage', 'db.ts'), "import type { Database } from 'bun:sqlite'\n")
    writeFileSync(join(root, 'src', 'diagnostics', 'platform.ts'), "export const driver = 'bun:sqlite'\n")
    writeFileSync(join(root, 'src', 'adapters', 'opencode', 'ok.ts'), "import type { Plugin } from '@opencode/plugin'\n")
    writeFileSync(join(root, 'src', 'ui', 'ok.ts'), "import type { Plugin } from '@opencode/plugin/tui'\n")
    writeFileSync(join(root, 'src', 'gui', 'ok.ts'), "import type { Context } from '@opencode/plugin/gui'\n")
    writeFileSync(join(root, 'src', 'server.ts'), "import { Plugin } from '@opencode/plugin'\n")
    writeFileSync(join(root, 'src', 'rpc.ts'), "import { Rpc } from '@opencode/plugin/rpc'\n")

    const violations = checkImportBoundaries(root)
    assert.equal(violations.length, 2)
    assert.ok(violations.some((v) => v.file.endsWith('src/storage/bad.ts') && v.specifier === '@opencode/plugin'))
    assert.ok(violations.some((v) => v.file.endsWith('src/storage/new-store.ts') && v.specifier === 'bun:sqlite'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
