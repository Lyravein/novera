import type { SqliteDb } from './db.js'
import { isValidScope } from './scope.js'

export type LeaseStore = ReturnType<typeof createLeaseStore>

/**
 * Per-scope SQLite lease store preventing multi-window maintenance races
 * without blocking or starving unrelated project scopes.
 */
export function createLeaseStore(db: SqliteDb) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function tryAcquire(scope: string, owner: string, ttlMs: number, nowMs = Date.now()): boolean {
    assertScope(scope)
    const trimmedOwner = owner.trim()
    if (!trimmedOwner || !Number.isFinite(ttlMs) || ttlMs <= 0) return false
    const expiresAt = nowMs + Math.floor(ttlMs)
    return db.runImmediate(() => {
      const res = db.run(
        `INSERT INTO scheduler_leases(scope, owner, expires_at, updated_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           owner = excluded.owner,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         WHERE scheduler_leases.owner = excluded.owner
            OR scheduler_leases.expires_at <= ?`,
        [scope, trimmedOwner, expiresAt, nowMs, nowMs],
      )
      return res.changes > 0
    })
  }

  function renew(scope: string, owner: string, ttlMs: number, nowMs = Date.now()): boolean {
    assertScope(scope)
    const trimmedOwner = owner.trim()
    if (!trimmedOwner || !Number.isFinite(ttlMs) || ttlMs <= 0) return false
    const expiresAt = nowMs + Math.floor(ttlMs)
    return db.runImmediate(() => {
      const res = db.run(
        `UPDATE scheduler_leases
         SET expires_at = ?, updated_at = ?
         WHERE scope = ? AND owner = ? AND expires_at > ?`,
        [expiresAt, nowMs, scope, trimmedOwner, nowMs],
      )
      return res.changes > 0
    })
  }

  function release(scope: string, owner: string): void {
    assertScope(scope)
    const trimmedOwner = owner.trim()
    if (!trimmedOwner) return
    db.runImmediate(() => {
      db.run('DELETE FROM scheduler_leases WHERE scope = ? AND owner = ?', [scope, trimmedOwner])
    })
  }

  return {
    tryAcquire,
    renew,
    release,
  }
}
