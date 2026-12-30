import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS } from '../../../dist/storage/schema.js'
import { wrapBunDatabase } from '../../../dist/storage/db.js'

export const SCOPE = '11111111-1111-4111-8111-111111111111'
export function claimsDb(t) {
  const raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) raw.exec(sql)
  const shim = {
    query: sql => raw.prepare(sql),
    prepare: sql => ({ get: (...p) => raw.prepare(sql).get(...p), all: (...p) => raw.prepare(sql).all(...p), finalize() {} }),
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: sql => raw.exec(sql),
    transaction: fn => ({ immediate(...args) {
      raw.exec('BEGIN IMMEDIATE')
      try { const result = fn(...args); raw.exec('COMMIT'); return result }
      catch (error) { raw.exec('ROLLBACK'); throw error }
    } }),
  }
  t.after(() => raw.close())
  return { raw, shim, db: wrapBunDatabase(shim) }
}
