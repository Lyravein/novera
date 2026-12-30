import { hasSessionDecisions, purgeAuxiliaryDecision, purgeSessionDecisions } from './admission-store.js'
import { reconcileRemovedEvidence } from './learning-procedures.js'
import type { SqliteDb } from './db.js'
import type { LearningStore } from './learning-store.js'
import type { PrivateMemoryStore } from './private-memory.js'
import { finishPurge } from './purge-content.js'
import {
  assertScope,
  forgetFactSql,
  purgeFtsShadowTables,
  recordBodyTombstones,
  setLastPurgeAt,
  tryTruncateWal,
} from './purge-hygiene.js'
import type { SkillStore } from './skill-store.js'

export {
  getLastPurgeAt,
  isWalTruncatePending,
  listOutdatedArtifacts,
  prepareArtifactPurge,
  normalizeBodyHash,
  purgeFtsShadowTables,
  purgeOutdatedArtifacts,
  setLastPurgeAt,
  tryTruncateWal,
} from './purge-hygiene.js'
export type { OutdatedArtifact } from './purge-hygiene.js'
export { purgeByContentScan } from './purge-content.js'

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
  afterCommit?: (fn: () => void) => void
  scrubLogs?: (needle: string) => number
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
    purgeAuxiliaryDecision(db, scope, 'checkpoint', row.id)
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
          purgeAuxiliaryDecision(db, scope, 'proactive', row.id)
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
  return finishPurge(deps, base, scope, reconciledSkillIds)
}

export function purgeSessionArtifacts(db: SqliteDb, scope: string, sessionId: string) {
  assertScope(scope)
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
    throw new Error('Invalid session ID')
  }
  const params = [scope, sessionId]
  db.exec('PRAGMA secure_delete=ON')
  const counts = db.runImmediate(() => {
    purgeSessionDecisions(db, scope, sessionId)
    const deletedCheckpoints = db.run('DELETE FROM checkpoints WHERE scope=? AND session_id=?', params).changes
    if (deletedCheckpoints) purgeFtsShadowTables(db)
    const deletedEpisodes = db.run('DELETE FROM episodes WHERE scope=? AND task_key=?', params).changes
    const cancelledJobs = db.run(
      `DELETE FROM learning_jobs WHERE scope=? AND status IN ('queued','leased','deferred')
       AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.taskKey') END = ?`,
      params,
    ).changes
    db.run('DELETE FROM proactive_notices WHERE scope=? AND task_key=?', params)
    const affected = db.query<{ procedure_id: string }>(
      'SELECT DISTINCT procedure_id FROM procedure_evidence WHERE scope=? AND task_key=?',
    ).all(...params)
    db.run('DELETE FROM procedure_evidence WHERE scope=? AND task_key=?', params)
    for (const row of affected) purgeAuxiliaryDecision(db, scope, 'proactive', row.procedure_id)
    reconcileRemovedEvidence(db, scope, affected, Date.now())
    return { deletedCheckpoints, deletedEpisodes, cancelledJobs }
  })
  return { ...counts, ...tryTruncateWal(db) }
}

export function createSessionPurge(db: SqliteDb) {
  return {
    hasArtifacts(scope: string, worktree: string, sessionId: string) {
      return Boolean(db.query(
        `SELECT 1 FROM checkpoints WHERE scope=? AND worktree=? AND session_id=?
         UNION ALL SELECT 1 FROM episodes WHERE scope=? AND worktree=? AND task_key=?
         UNION ALL SELECT 1 FROM proactive_notices WHERE scope=? AND task_key=? LIMIT 1`,
      ).get(scope, worktree, sessionId, scope, worktree, sessionId, scope, sessionId)) || hasSessionDecisions(db, scope, sessionId)
    },
    purge: (scope: string, sessionId: string) => purgeSessionArtifacts(db, scope, sessionId),
  }
}
