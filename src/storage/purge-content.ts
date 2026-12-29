import { invalidatePendingNotices, purgeAuxiliaryDecision } from './admission-store.js'
import { scrubOperationalLogs } from '../diagnostics/logger.js'
import { removePublishedSkill, removeStagedSkillFiles } from '../skills/publisher.js'
import type { SqliteDb } from './db.js'
import type { PurgeDeps, PurgeSummary } from './purge.js'
import {
  assertScope,
  forgetFactSql,
  purgeFtsShadowTables,
  recordBodyTombstones,
  setLastPurgeAt,
  tryTruncateWal,
} from './purge-hygiene.js'

type RawRow = Record<string, unknown>

function matchesNeedle(value: unknown, needleLower: string): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(needleLower)
}

function rowMatches(row: RawRow, needleLower: string): boolean {
  return Object.values(row).some((value) => matchesNeedle(value, needleLower))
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
    if (typeof row.id === 'string' && (table === 'checkpoints' || table === 'skill_companions')) {
      purgeAuxiliaryDecision(db, scope, table === 'checkpoints' ? 'checkpoint' : 'companion', row.id)
    }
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

export function removeReconciledSkillFiles(
  skillsRoot: string,
  scope: string,
  skillIds: readonly string[],
): void {
  for (const skillId of skillIds) {
    removePublishedSkill(skillsRoot, scope, skillId)
    removeStagedSkillFiles(skillsRoot, scope, skillId)
  }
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
      purgeAuxiliaryDecision(db, scope, 'proactive', row.id)
      db.run('DELETE FROM procedure_evidence WHERE scope=? AND procedure_id=?', [scope, row.id])
      db.run('DELETE FROM procedures WHERE scope=? AND id=?', [scope, row.id])
    }
    deleteGenericMatches(db, scope, 'procedure_evidence', needleLower)
    const invalidatedProcedures = matchedProcedures.length

    const deletedJobs = deleteGenericMatches(db, scope, 'learning_jobs', needleLower)
    matchedSkillIds = purgeMatchingSkills(db, scope, needleLower)
    const removedSkills = matchedSkillIds.size
    invalidatePendingNotices(db, scope)
    deleteGenericMatches(db, scope, 'proactive_notices', needleLower)

    deleteGenericMatches(db, scope, 'pending', needleLower)
    deleteGenericMatches(db, scope, 'observations', needleLower)
    deleteGenericMatches(db, scope, 'exclusions', needleLower)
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

  return finishPurge(deps, base, scope, [...matchedSkillIds], needle)
}

export function finishPurge(
  deps: PurgeDeps,
  summary: PurgeSummary,
  scope: string,
  skillIds: readonly string[],
  needle?: string,
): PurgeSummary {
  const finish = () => {
    try {
      if (needle) summary.scrubbedLogLines = (deps.scrubLogs ?? scrubOperationalLogs)(needle)
      if (deps.skillsRoot) removeReconciledSkillFiles(deps.skillsRoot, scope, skillIds)
    } finally {
      summary.walPending = tryTruncateWal(deps.db).walPending
    }
  }
  if (deps.afterCommit) deps.afterCommit(finish)
  else finish()
  return summary
}
