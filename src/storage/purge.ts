import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { scrubOperationalLogs } from '../diagnostics/logger.js'
import { removePublishedSkill, removeStagedSkillFiles } from '../skills/publisher.js'
import type { SqliteDb } from './db.js'
import { isSafeOwnerFileStat } from './fs-guard.js'
import type { LearningStore } from './learning-store.js'
import type { PrivateMemoryStore } from './private-memory.js'
import { isValidScope } from './scope.js'
import type { SkillStore } from './skill-store.js'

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
  const artifacts = listOutdatedArtifacts(dataDir, lastPurgeAt)
  const deleted: string[] = []
  for (const artifact of artifacts) {
    const relative = artifact.kind === 'backup' ? `backups/${artifact.name}` : artifact.name
    const file = join(dataDir, relative)
    try {
      const stat = lstatSync(file)
      if (!isSafeOwnerFileStat(stat) || stat.mtimeMs >= lastPurgeAt) continue
      unlinkSync(file)
      deleted.push(relative)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return { deleted }
}

export type PurgeSummary = {
  deletedMemories: number
  deletedCheckpoints: number
  deletedEpisodes: number
  deletedJobs: number
  invalidatedProcedures: number
  removedSkills: number
  scrubbedLogLines: number
  recordedTombstones: number
  walPending: boolean
}

export type PurgeDeps = {
  db: SqliteDb
  privateStore?: PrivateMemoryStore
  learning?: LearningStore
  skills?: SkillStore
  skillsRoot?: string
  scrubLogs?: (needle: string) => number
}

type RawRow = Record<string, unknown>

function assertScope(scope: string): void {
  if (!isValidScope(scope)) throw new Error('Invalid scope')
}

function matchesNeedle(value: unknown, needleLower: string): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(needleLower)
}

function rowMatches(row: RawRow, needleLower: string): boolean {
  return Object.values(row).some((value) => matchesNeedle(value, needleLower))
}

function recordBodyTombstones(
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

function forgetFactSql(db: SqliteDb, scope: string, fact: string): boolean {
  const exists = db.query<{ one: number }, [string, string]>(
    'SELECT 1 AS one FROM memories WHERE scope=? AND fact=? LIMIT 1',
  ).get(scope, fact)
  if (!exists) return false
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
  db.run(
    'INSERT INTO generations(scope, epoch) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1',
    [scope],
  )
  return true
}

function collectForgottenSources(db: SqliteDb, scope: string, fact: string): string[] {
  const sources = new Set<string>()
  const evidenceSources = db.query<{ source: string }, [string, string]>(
    `SELECT DISTINCT e.source FROM evidence e
     JOIN memories m ON m.id=e.memory
     WHERE m.scope=? AND m.fact=?`,
  ).all(scope, fact)
  for (const row of evidenceSources) sources.add(row.source)
  const pendingSources = db.query<{ source: string }, [string, string]>(
    'SELECT DISTINCT source FROM pending WHERE scope=? AND fact=?',
  ).all(scope, fact)
  for (const row of pendingSources) sources.add(row.source)
  return [...sources]
}

function scrubCheckpointFactRefs(db: SqliteDb, scope: string, fact: string): void {
  const rows = db.query<{ id: string; memory_refs: string }, [string]>(
    'SELECT id, memory_refs FROM checkpoints WHERE scope=?',
  ).all(scope)
  const prefixed = `fact:${fact}`
  for (const row of rows) {
    let refs: unknown
    try {
      refs = JSON.parse(row.memory_refs)
    } catch {
      continue
    }
    if (!Array.isArray(refs)) continue
    const next = refs.filter((ref) => ref !== fact && ref !== prefixed)
    if (next.length === refs.length) continue
    db.run('UPDATE checkpoints SET memory_refs=? WHERE scope=? AND id=?', [
      JSON.stringify(next),
      scope,
      row.id,
    ])
  }
}

function deleteForgottenJobs(db: SqliteDb, scope: string, tokens: readonly string[]): number {
  const rows = db.query<{
    id: string
    work_key: string
    payload: string
    last_error_code: string | null
  }, [string]>(
    'SELECT id, work_key, payload, last_error_code FROM learning_jobs WHERE scope=?',
  ).all(scope)
  let deleted = 0
  for (const row of rows) {
    const haystack = `${row.work_key}\n${row.payload}\n${row.last_error_code ?? ''}`
    if (!tokens.some((token) => token && haystack.includes(token))) continue
    const res = db.run('DELETE FROM learning_jobs WHERE scope=? AND id=?', [scope, row.id])
    deleted += res.changes
  }
  return deleted
}

function collectReconciledSkillIds(db: SqliteDb, scope: string): string[] {
  return db.query<{ skill_id: string }, [string, string]>(
    `SELECT DISTINCT skill_id FROM skills
     WHERE scope=? AND (
       status IN ('disabled','archived')
       OR source_procedure_id IN (
         SELECT id FROM procedures WHERE scope=? AND status IN ('invalidated','archived')
       )
     )`,
  ).all(scope, scope).map((row) => row.skill_id)
}

function removeReconciledSkillFiles(
  skillsRoot: string,
  scope: string,
  skillIds: readonly string[],
): void {
  for (const skillId of skillIds) {
    removePublishedSkill(skillsRoot, scope, skillId)
    removeStagedSkillFiles(skillsRoot, scope, skillId)
  }
}

export function purgeByFactId(
  deps: PurgeDeps,
  scope: string,
  fact: string,
  nowMs = Date.now(),
): PurgeSummary {
  assertScope(scope)
  const { db } = deps
  let reconciledSkillIds: string[] = []
  const base = db.runImmediate(() => {
    db.exec('PRAGMA secure_delete=ON')

    const bodyRows = db.query<{ body: string }, [string, string]>(
      'SELECT body FROM memories WHERE scope=? AND fact=?',
    ).all(scope, fact)
    const sourceTokens = collectForgottenSources(db, scope, fact)
    const recordedTombstones = recordBodyTombstones(
      db,
      scope,
      fact,
      bodyRows.map((row) => row.body),
      nowMs,
    )

    let deletedMemories = 0
    if (deps.privateStore) {
      if (deps.privateStore.forget(scope, fact)) deletedMemories = 1
    } else if (forgetFactSql(db, scope, fact)) {
      deletedMemories = 1
    }

    let invalidatedProcedures = 0
    const beforeStatuses = new Map<string, string>()
    if (deps.learning) {
      for (const row of db.query<{ id: string; status: string }, [string]>(
        'SELECT id, status FROM procedures WHERE scope=?',
      ).all(scope)) {
        beforeStatuses.set(row.id, row.status)
      }
    }
    deps.learning?.onScopeForget(scope, nowMs)
    deps.skills?.onScopeForget(scope, nowMs)
    if (beforeStatuses.size > 0) {
      for (const row of db.query<{ id: string; status: string }, [string]>(
        'SELECT id, status FROM procedures WHERE scope=?',
      ).all(scope)) {
        if (beforeStatuses.get(row.id) !== 'invalidated' && row.status === 'invalidated') {
          invalidatedProcedures++
        }
      }
    }

    scrubCheckpointFactRefs(db, scope, fact)
    const tokens = [fact, `fact:${fact}`, ...sourceTokens]
    const deletedJobs = deleteForgottenJobs(db, scope, tokens)
    reconciledSkillIds = collectReconciledSkillIds(db, scope)
    const removedSkills = reconciledSkillIds.length

    setLastPurgeAt(db, nowMs)
    purgeFtsShadowTables(db)
    return {
      deletedMemories,
      deletedCheckpoints: 0,
      deletedEpisodes: 0,
      deletedJobs,
      invalidatedProcedures,
      removedSkills,
      scrubbedLogLines: 0,
      recordedTombstones,
      walPending: false,
    }
  })
  if (deps.skillsRoot) removeReconciledSkillFiles(deps.skillsRoot, scope, reconciledSkillIds)
  const { walPending } = tryTruncateWal(db)
  return { ...base, walPending }
}

function deleteGenericMatches(
  db: SqliteDb,
  scope: string,
  table: string,
  needleLower: string,
): number {
  const rows = db.query<RawRow, [string]>(
    `SELECT rowid AS __rowid, * FROM ${table} WHERE scope=?`,
  ).all(scope)
  let deleted = 0
  for (const row of rows) {
    if (!rowMatches(row, needleLower)) continue
    const res = db.run(`DELETE FROM ${table} WHERE rowid=?`, [row.__rowid as number])
    deleted += res.changes
  }
  return deleted
}

function purgeMatchingSkills(
  db: SqliteDb,
  scope: string,
  needleLower: string,
): Set<string> {
  const skillRows = db.query<RawRow, [string]>(
    'SELECT rowid AS __rowid, * FROM skills WHERE scope=?',
  ).all(scope)
  const matchedSkills = skillRows.filter((row) => rowMatches(row, needleLower))
  const versionRows = db.query<RawRow, [string]>(
    `SELECT v.rowid AS __rowid, v.*, s.skill_id AS owner_skill_id
     FROM skill_versions v
     LEFT JOIN skills s ON s.id=v.skill_row_id AND s.scope=v.scope
     WHERE v.scope=?`,
  ).all(scope)
  const matchedVersions = versionRows.filter((row) => rowMatches(row, needleLower))

  const skillIds = new Set<string>()
  for (const row of matchedSkills) {
    if (typeof row.skill_id === 'string') skillIds.add(row.skill_id)
  }
  for (const row of matchedVersions) {
    if (typeof row.owner_skill_id === 'string') skillIds.add(row.owner_skill_id)
  }

  const deletedVersionOwners = new Map<string, Set<number>>()
  for (const row of matchedVersions) {
    if (typeof row.skill_row_id !== 'string' || typeof row.version !== 'number') continue
    const versions = deletedVersionOwners.get(row.skill_row_id) ?? new Set<number>()
    versions.add(row.version)
    deletedVersionOwners.set(row.skill_row_id, versions)
  }

  deleteGenericMatches(db, scope, 'skill_evaluations', needleLower)
  deleteGenericMatches(db, scope, 'skill_companions', needleLower)

  for (const row of matchedVersions) {
    db.run('DELETE FROM skill_versions WHERE rowid=?', [row.__rowid as number])
  }
  for (const row of matchedSkills) {
    if (typeof row.id !== 'string') continue
    db.run('DELETE FROM skill_evaluations WHERE scope=? AND skill_row_id=?', [scope, row.id])
    db.run('DELETE FROM skill_versions WHERE scope=? AND skill_row_id=?', [scope, row.id])
    db.run('DELETE FROM skills WHERE scope=? AND id=?', [scope, row.id])
  }

  // A version deleted by needle must not leave its owner active with a dangling
  // active_version pointing at a version row and disk file that no longer exist.
  for (const [skillRowId, deletedVersions] of deletedVersionOwners) {
    const owner = db.query<{ active_version: number | null }, [string, string]>(
      'SELECT active_version FROM skills WHERE scope=? AND id=?',
    ).get(scope, skillRowId)
    if (!owner) continue
    const remaining = db.query<{ c: number }, [string, string]>(
      'SELECT count(*) AS c FROM skill_versions WHERE scope=? AND skill_row_id=?',
    ).get(scope, skillRowId)?.c ?? 0
    if (remaining === 0) {
      db.run('DELETE FROM skill_evaluations WHERE scope=? AND skill_row_id=?', [scope, skillRowId])
      db.run('DELETE FROM skills WHERE scope=? AND id=?', [scope, skillRowId])
    } else if (owner.active_version !== null && deletedVersions.has(owner.active_version)) {
      db.run(
        "UPDATE skills SET status='disabled', active_version=NULL WHERE scope=? AND id=?",
        [scope, skillRowId],
      )
    }
  }

  return skillIds
}

export function purgeByContentScan(
  deps: PurgeDeps,
  scope: string,
  needle: string,
  nowMs = Date.now(),
): PurgeSummary {
  assertScope(scope)
  if (!needle || needle.trim().length === 0) {
    throw new Error('Invalid purge needle')
  }
  const { db } = deps
  const needleLower = needle.toLowerCase()

  let matchedSkillIds: Set<string> = new Set()
  const base = db.runImmediate(() => {
    db.exec('PRAGMA secure_delete=ON')

    let deletedMemories = 0
    let recordedTombstones = 0
    const memoryRows = db.query<{ fact: string; body: string }, [string]>(
      'SELECT fact, body FROM memories WHERE scope=?',
    ).all(scope)
    const bodiesByFact = new Map<string, string[]>()
    for (const row of memoryRows) {
      if (!rowMatches(row, needleLower)) continue
      const bodies = bodiesByFact.get(row.fact) ?? []
      bodies.push(row.body)
      bodiesByFact.set(row.fact, bodies)
    }
    if (bodiesByFact.size > 0) {
      const allByFact = new Map<string, string[]>()
      for (const row of memoryRows) {
        if (!bodiesByFact.has(row.fact)) continue
        const bodies = allByFact.get(row.fact) ?? []
        bodies.push(row.body)
        allByFact.set(row.fact, bodies)
      }
      const forgottenFacts = [...bodiesByFact.keys()]
      for (const fact of forgottenFacts) {
        const tombstoneFact = matchesNeedle(fact, needleLower) ? null : fact
        recordedTombstones += recordBodyTombstones(
          db,
          scope,
          tombstoneFact,
          allByFact.get(fact) ?? bodiesByFact.get(fact) ?? [],
          nowMs,
        )
        const forgotten = deps.privateStore
          ? deps.privateStore.forget(scope, fact)
          : forgetFactSql(db, scope, fact)
        if (forgotten) deletedMemories++
      }
    }

    const deletedCheckpoints = deleteGenericMatches(db, scope, 'checkpoints', needleLower)
    const deletedEpisodes = deleteGenericMatches(db, scope, 'episodes', needleLower)

    const procedureRows = db.query<RawRow, [string]>(
      'SELECT rowid AS __rowid, * FROM procedures WHERE scope=?',
    ).all(scope)
    const matchedProcedures = procedureRows.filter((row) => rowMatches(row, needleLower))
    for (const row of matchedProcedures) {
      if (typeof row.id !== 'string') continue
      db.run('DELETE FROM procedure_evidence WHERE scope=? AND procedure_id=?', [scope, row.id])
      db.run('DELETE FROM procedures WHERE scope=? AND id=?', [scope, row.id])
    }
    deleteGenericMatches(db, scope, 'procedure_evidence', needleLower)
    const invalidatedProcedures = matchedProcedures.length

    const deletedJobs = deleteGenericMatches(db, scope, 'learning_jobs', needleLower)
    matchedSkillIds = purgeMatchingSkills(db, scope, needleLower)
    const removedSkills = matchedSkillIds.size
    deleteGenericMatches(db, scope, 'proactive_notices', needleLower)

    deleteGenericMatches(db, scope, 'pending', needleLower)
    deleteGenericMatches(db, scope, 'observations', needleLower)
    deleteGenericMatches(db, scope, 'exclusions', needleLower)
    deleteGenericMatches(db, scope, 'memory_meta', needleLower)
    deleteGenericMatches(db, scope, 'import_cursors', needleLower)
    deleteGenericMatches(db, scope, 'import_seen_sessions', needleLower)

    const tombstoneRows = db.query<{ rowid: number; fact: string | null }, [string]>(
      'SELECT rowid AS rowid, fact FROM restore_exclusions WHERE scope=?',
    ).all(scope)
    for (const row of tombstoneRows) {
      if (!matchesNeedle(row.fact, needleLower)) continue
      db.run('UPDATE restore_exclusions SET fact=NULL WHERE rowid=?', [row.rowid])
    }

    setLastPurgeAt(db, nowMs)
    purgeFtsShadowTables(db)
    return {
      deletedMemories,
      deletedCheckpoints,
      deletedEpisodes,
      deletedJobs,
      invalidatedProcedures,
      removedSkills,
      scrubbedLogLines: 0,
      recordedTombstones,
      walPending: false,
    }
  })

  const scrubbedLogLines = deps.scrubLogs
    ? deps.scrubLogs(needle)
    : scrubOperationalLogs(needle)
  if (deps.skillsRoot) removeReconciledSkillFiles(deps.skillsRoot, scope, [...matchedSkillIds])
  const { walPending } = tryTruncateWal(db)
  return { ...base, scrubbedLogLines, walPending }
}
