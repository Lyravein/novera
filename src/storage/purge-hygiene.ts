import { purgeAuxiliaryDecision, purgeFactDecisions } from './admission-store.js'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { SqliteDb } from './db.js'
import { isSafeOwnerFileStat } from './fs-guard.js'
import { isValidScope } from './scope.js'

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
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkpoints_fts'").get()) {
    try {
      db.run("INSERT INTO checkpoints_fts(checkpoints_fts, rank) VALUES('secure-delete', 1)")
    } catch {
      // FTS5 secure-delete unsupported; rebuild below still scrubs deleted terms.
    }
    db.run("INSERT INTO checkpoints_fts(checkpoints_fts) VALUES('rebuild')")
  }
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

export type OutdatedArtifact = {
  kind: 'snapshot' | 'backup'
  name: string
  mtimeMs: number
}

function isOutdatedSnapshotName(name: string): boolean {
  return /^novera\.db\.(?:v\d+|pre-restore)\..+\.db$/.test(name)
}

export function listOutdatedArtifacts(dataDir: string, lastPurgeAt: number): OutdatedArtifact[] {
  if (!Number.isFinite(lastPurgeAt) || lastPurgeAt <= 0) return []
  const artifacts: OutdatedArtifact[] = []
  const scan = (dir: string, kind: OutdatedArtifact['kind'], matches: (name: string) => boolean): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const name of entries) {
      if (!matches(name)) continue
      const file = join(dir, name)
      let stat
      try {
        stat = lstatSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!isSafeOwnerFileStat(stat)) continue
      if (stat.mtimeMs < lastPurgeAt) artifacts.push({ kind, name, mtimeMs: stat.mtimeMs })
    }
  }

  scan(dataDir, 'snapshot', isOutdatedSnapshotName)
  const backupsDir = join(dataDir, 'backups')
  let backupsStat
  try {
    backupsStat = lstatSync(backupsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    backupsStat = undefined
  }
  if (backupsStat?.isDirectory() && !backupsStat.isSymbolicLink()) {
    scan(backupsDir, 'backup', (name) => name.endsWith('.zip'))
  }
  artifacts.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  return artifacts
}

export function purgeOutdatedArtifacts(dataDir: string, lastPurgeAt: number): { deleted: string[] } {
  return prepareArtifactPurge(dataDir, lastPurgeAt).purge()
}

export function prepareArtifactPurge(dataDir: string, lastPurgeAt: number) {
  const artifacts = listOutdatedArtifacts(dataDir, lastPurgeAt)
  return {
    artifacts,
    revision: JSON.stringify([lastPurgeAt, artifacts]),
    purge: () => deleteListedArtifacts(dataDir, lastPurgeAt, artifacts),
  }
}

function deleteListedArtifacts(dataDir: string, lastPurgeAt: number, artifacts: OutdatedArtifact[]) {
  const deleted: string[] = []
  for (const artifact of artifacts) {
    const relative = artifact.kind === 'backup' ? `backups/${artifact.name}` : artifact.name
    const file = join(dataDir, relative)
    try {
      const stat = lstatSync(file)
      if (!isSafeOwnerFileStat(stat) || stat.mtimeMs !== artifact.mtimeMs || stat.mtimeMs >= lastPurgeAt) continue
      unlinkSync(file)
      deleted.push(relative)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return { deleted }
}

export function assertScope(scope: string): void {
  if (!isValidScope(scope)) throw new Error('Invalid scope')
}

export function recordBodyTombstones(
  db: SqliteDb,
  scope: string,
  fact: string | null,
  bodies: readonly string[],
  nowMs: number,
): number {
  let inserted = 0
  const seen = new Set<string>()
  for (const body of bodies) {
    const hash = normalizeBodyHash(body)
    if (seen.has(hash)) continue
    seen.add(hash)
    const res = db.run(
      `INSERT OR IGNORE INTO restore_exclusions(scope, content_sha256, fact, purged_at)
       VALUES(?,?,?,?)`,
      [scope, hash, fact, nowMs],
    )
    inserted += res.changes
  }
  return inserted
}

/** Remove derived cards that could retain a forgotten or redacted decision body. */
export function purgeFactSessionCards(db: SqliteDb, scope: string, fact: string): number {
  if (!db.query("SELECT 1 FROM pragma_table_info('checkpoints') WHERE name='card_kind'").get()) return 0
  const rows = db.query<{ id: string }>(`SELECT c.id FROM checkpoints c
    WHERE c.scope=? AND c.card_kind='session_card' AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(c.memory_refs) THEN c.memory_refs ELSE '[]' END) r WHERE r.value IN (?,?))`)
    .all(scope, fact, `fact:${fact}`)
  if (!rows.length) return 0
  db.exec('PRAGMA secure_delete=ON')
  for (const row of rows) {
    purgeAuxiliaryDecision(db, scope, 'checkpoint', row.id)
    db.run('DELETE FROM checkpoints WHERE scope=? AND id=?', [scope, row.id])
  }
  purgeFtsShadowTables(db)
  return rows.length
}

export function forgetFactSql(db: SqliteDb, scope: string, fact: string): boolean {
  const exists = db.query<{ one: number }, [string, string]>(
    'SELECT 1 AS one FROM memories WHERE scope=? AND fact=? LIMIT 1',
  ).get(scope, fact)
  if (!exists) return false
  purgeFactSessionCards(db, scope, fact)
  purgeFactDecisions(db, scope, fact)
  db.run(
    'INSERT OR IGNORE INTO exclusions(scope, source) SELECT scope, source FROM pending WHERE scope=? AND fact=?',
    [scope, fact],
  )
  db.run(
    'DELETE FROM pending WHERE scope=? AND source IN (SELECT source FROM exclusions WHERE scope=?)',
    [scope, scope],
  )
  db.run(
    `INSERT OR IGNORE INTO exclusions(scope, source)
     SELECT e.scope, e.source FROM evidence e
     JOIN memories m ON m.id=e.memory
     WHERE m.scope=? AND m.fact=?`,
    [scope, fact],
  )
  db.run('INSERT OR IGNORE INTO exclusions(scope, source) VALUES(?, ?)', [scope, `fact:${fact}`])
  db.run(
    'DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memories WHERE scope=? AND fact=?)',
    [scope, fact],
  )
  db.run('DELETE FROM memories WHERE scope=? AND fact=?', [scope, fact])
  db.run(
    `DELETE FROM observations WHERE scope=? AND NOT EXISTS
     (SELECT 1 FROM evidence WHERE scope=observations.scope AND source=observations.source)`,
    [scope],
  )
  db.run('DELETE FROM memory_meta WHERE scope=? AND fact=?', [scope, fact])
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_claims'").get()) {
    db.run('DELETE FROM memory_claims WHERE scope=? AND fact=?', [scope, fact])
  }
  db.run(
    'INSERT INTO generations(scope, epoch) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1',
    [scope],
  )
  return true
}
