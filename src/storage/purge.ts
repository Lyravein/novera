import { createHash } from 'node:crypto'
import type { SqliteDb } from './db.js'

export function normalizeBodyHash(body: string): string {
  return createHash('sha256').update(body.trim().replace(/\s+/g, ' ')).digest('hex')
}

function isBusyError(error: unknown): boolean {
  const errcode = Number((error as { errcode?: unknown } | null)?.errcode)
  if (errcode === 5 || errcode === 6) return true
  const message = error instanceof Error ? error.message : String(error)
  return /database (table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
}

/**
 * Enables SQLite and FTS5 secure-delete, then rebuilds the FTS index.
 * Callers scrubbing deletes should set PRAGMA secure_delete=ON before deleting
 * rows, then call this to remove delete markers and stale shadow-table bytes.
 * Always rebuilding also scrubs rows deleted before secure-delete was enabled.
 * When FTS5 secure-delete is unsupported (SQLite < 3.44), rebuild is the fallback.
 */
export function purgeFtsShadowTables(db: SqliteDb): { mode: 'secure-delete' | 'rebuild' } {
  db.exec('PRAGMA secure_delete=ON')
  let mode: 'secure-delete' | 'rebuild' = 'secure-delete'
  try {
    db.run("INSERT INTO memory_fts(memory_fts, rank) VALUES('secure-delete', 1)")
  } catch {
    mode = 'rebuild'
  }
  db.run("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')")
  return { mode }
}

export function tryTruncateWal(db: SqliteDb): { walPending: boolean } {
  let pending: boolean
  try {
    const row = db.query<{ busy?: number; log?: number; checkpointed?: number }>(
      'PRAGMA wal_checkpoint(TRUNCATE)',
    ).get()
    pending = (row?.busy ?? 1) !== 0
  } catch (error) {
    if (!isBusyError(error)) throw error
    pending = true
  }
  try {
    db.run(
      `INSERT INTO novera_meta(key, value) VALUES('wal_truncate_pending', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [pending ? '1' : '0'],
    )
  } catch (error) {
    if (!isBusyError(error)) throw error
    return { walPending: true }
  }
  return { walPending: pending }
}

export function isWalTruncatePending(db: SqliteDb): boolean {
  const row = db.query<{ value?: string }>(
    "SELECT value FROM novera_meta WHERE key='wal_truncate_pending'",
  ).get()
  return row?.value === '1'
}

export function getLastPurgeAt(db: SqliteDb): number {
  const row = db.query<{ value?: string }>(
    "SELECT value FROM novera_meta WHERE key='last_purge_at'",
  ).get()
  const parsed = Number(row?.value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function setLastPurgeAt(db: SqliteDb, nowMs: number): void {
  db.run(
    `INSERT INTO novera_meta(key, value) VALUES('last_purge_at', ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    [String(nowMs)],
  )
}
