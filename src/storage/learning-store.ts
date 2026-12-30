import { purgeAuxiliaryDecision } from './admission-store.js'
import { wrapBunDatabase } from './db.js'
import { purgeFtsShadowTables } from './purge-hygiene.js'
import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { createProcedureOps } from './learning-procedures.js'
import {
  INFERENCE_MODES,
  JOB_STATUSES,
  PROCEDURE_STATUSES,
  toEpisode,
  toJob,
  type EpisodeRecord,
  type EpisodeRow,
  type InferenceMode,
  type JobRow,
  type LearningJobRecord,
  type LearningJobStatus,
  type LearningSettings,
  type ProcedureRecord,
  type ProcedureStatus,
  type SettingsRow,
} from './learning-types.js'
import { isValidScope } from './scope.js'

export {
  INFERENCE_MODES,
  JOB_STATUSES,
  PROCEDURE_STATUSES,
  type EpisodeRecord,
  type InferenceMode,
  type LearningJobRecord,
  type LearningJobStatus,
  type LearningSettings,
  type ProcedureRecord,
  type ProcedureStatus,
}

const DAY_MS = 24 * 60 * 60 * 1000

export type LearningStore = ReturnType<typeof createLearningStore>

export function createLearningStore(db: Database) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  const procOps = createProcedureOps(db, assertScope)

  function learningRevision(scope: string): string {
    assertScope(scope)
    const setRow = db.query<{ updated_at: number }, [string]>(
      'SELECT updated_at FROM learning_settings WHERE scope=?',
    ).get(scope)
    const procRow = db.query<{ cnt: number; max_upd: number | null; act: number | null }, [string]>(
      "SELECT count(*) AS cnt, max(updated_at) AS max_upd, sum(CASE WHEN status='active' THEN 1 ELSE 0 END) AS act FROM procedures WHERE scope=?",
    ).get(scope)
    const jobRow = db.query<{ cnt: number; max_upd: number | null }, [string]>(
      'SELECT count(*) AS cnt, max(updated_at) AS max_upd FROM learning_jobs WHERE scope=?',
    ).get(scope)
    return `${setRow?.updated_at ?? 0}:${procRow?.cnt ?? 0}:${procRow?.max_upd ?? 0}:${procRow?.act ?? 0}:${jobRow?.cnt ?? 0}:${jobRow?.max_upd ?? 0}`
  }

  function scopeGeneration(scope: string): number {
    assertScope(scope)
    return db.query<{ epoch: number }, [string]>(
      'SELECT epoch FROM generations WHERE scope=?',
    ).get(scope)?.epoch ?? 0
  }

  function isSourceExcluded(scope: string, source: string): boolean {
    assertScope(scope)
    const row = db.query<{ found: number }, [string, string]>(
      'SELECT 1 AS found FROM exclusions WHERE scope=? AND source=?',
    ).get(scope, source)
    return row?.found === 1
  }

  function getSettings(scope: string): LearningSettings {
    assertScope(scope)
    const row = db.query<SettingsRow, [string]>(
      'SELECT * FROM learning_settings WHERE scope=?',
    ).get(scope)
    if (!row) {
      return {
        scope,
        inferenceMode: 'auto',
        customModel: null,
        paused: false,
        localOnlyDisclosure: false,
        updatedAt: 0,
      }
    }
    return {
      scope: row.scope,
      inferenceMode: row.inference_mode,
      customModel: row.custom_model,
      paused: row.paused === 1,
      localOnlyDisclosure: row.local_only_disclosure === 1,
      updatedAt: row.updated_at,
    }
  }

  function updateSettings(
    scope: string,
    patch: Partial<Pick<LearningSettings, 'inferenceMode' | 'customModel' | 'paused' | 'localOnlyDisclosure'>>,
    nowMs = Date.now(),
  ): LearningSettings {
    assertScope(scope)
    const current = getSettings(scope)
    const next: LearningSettings = {
      scope,
      inferenceMode: patch.inferenceMode ?? current.inferenceMode,
      customModel: patch.customModel !== undefined ? patch.customModel : current.customModel,
      paused: patch.paused ?? current.paused,
      localOnlyDisclosure: patch.localOnlyDisclosure ?? current.localOnlyDisclosure,
      updatedAt: nowMs,
    }
    const isDefault =
      next.inferenceMode === 'auto' &&
      next.customModel === null &&
      !next.paused &&
      !next.localOnlyDisclosure
    if (isDefault) {
      db.run('DELETE FROM learning_settings WHERE scope=?', [scope])
      return { ...next, updatedAt: 0 }
    }
    db.run(
      `INSERT INTO learning_settings(scope, inference_mode, custom_model, paused, local_only_disclosure, updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(scope) DO UPDATE SET
         inference_mode=excluded.inference_mode,
         custom_model=excluded.custom_model,
         paused=excluded.paused,
         local_only_disclosure=excluded.local_only_disclosure,
         updated_at=excluded.updated_at`,
      [
        scope,
        next.inferenceMode,
        next.customModel,
        next.paused ? 1 : 0,
        next.localOnlyDisclosure ? 1 : 0,
        nowMs,
      ],
    )
    return next
  }

  function recordEpisode(
    input: {
      scope: string
      worktree: string
      taskKey: string
      source: string
      category: string
      situation: string
      attempted: string
      failureKind?: string | null
      recovery?: string | null
      outcome: 'failed' | 'recovered' | 'succeeded'
      verified: boolean
    },
    nowMs = Date.now(),
  ): { inserted: boolean; episode: EpisodeRecord } {
    assertScope(input.scope)
    const id = randomUUID()
    const res = db.run(
      `INSERT OR IGNORE INTO episodes(
        id, scope, worktree, task_key, source, category, situation, attempted,
        failure_kind, recovery, outcome, verified, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.scope,
        input.worktree,
        input.taskKey,
        input.source,
        input.category,
        input.situation,
        input.attempted,
        input.failureKind ?? null,
        input.recovery ?? null,
        input.outcome,
        input.verified ? 1 : 0,
        nowMs,
        nowMs,
      ],
    )
    const row = db.query<EpisodeRow, [string, string]>(
      'SELECT * FROM episodes WHERE scope=? AND source=?',
    ).get(input.scope, input.source)!
    return { inserted: res.changes > 0, episode: toEpisode(row) }
  }

  function findLatestFailedEpisode(
    scope: string,
    worktree: string,
    taskKey: string,
    category: string,
  ): EpisodeRecord | undefined {
    assertScope(scope)
    const row = db.query<EpisodeRow, [string, string, string, string]>(
      `SELECT * FROM episodes
       WHERE scope=? AND worktree=? AND task_key=? AND category=? AND outcome='failed'
       ORDER BY created_at DESC LIMIT 1`,
    ).get(scope, worktree, taskKey, category)
    return row ? toEpisode(row) : undefined
  }

  function markEpisodeRecovered(scope: string, episodeId: string, recovery: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const res = db.run(
      "UPDATE episodes SET outcome='recovered', recovery=?, verified=1, updated_at=? WHERE scope=? AND id=?",
      [recovery, nowMs, scope, episodeId],
    )
    return res.changes > 0
  }

  function countEpisodes(scope: string): number {
    assertScope(scope)
    return db.query<{ cnt: number }, [string]>(
      'SELECT count(*) AS cnt FROM episodes WHERE scope=?',
    ).get(scope)?.cnt ?? 0
  }

  function enqueueJob(input: {
    scope: string
    workKey: string
    kind: 'reflect' | 'retention'
    payload: string
    scopeGeneration: number
    nowMs?: number
  }): { enqueued: boolean; job: LearningJobRecord } {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    const id = randomUUID()
    const res = db.run(
      `INSERT OR IGNORE INTO learning_jobs(
        id, scope, work_key, kind, payload, status, attempts, max_attempts,
        lease_owner, lease_expires_at, scope_generation, last_error_code, created_at, updated_at
      ) VALUES(?,?,?,?,?,'queued',0,3,NULL,NULL,?,NULL,?,?)`,
      [id, input.scope, input.workKey, input.kind, input.payload, input.scopeGeneration, nowMs, nowMs],
    )
    const row = db.query<JobRow, [string, string]>(
      'SELECT * FROM learning_jobs WHERE scope=? AND work_key=?',
    ).get(input.scope, input.workKey)!
    return { enqueued: res.changes > 0, job: toJob(row) }
  }

  function claimNextJob(scope: string, leaseOwner: string, leaseMs: number, nowMs = Date.now()): LearningJobRecord | undefined {
    assertScope(scope)
    return db.transaction(() => {
      db.run(
        `UPDATE learning_jobs
         SET status='failed', lease_owner=NULL, lease_expires_at=NULL,
             last_error_code=COALESCE(last_error_code, 'max_attempts_exceeded'), updated_at=?
         WHERE scope=? AND attempts >= max_attempts
           AND (status='deferred' OR (status='leased' AND lease_expires_at <= ?))`,
        [nowMs, scope, nowMs],
      )
      const candidate = db.query<JobRow, [string, number]>(
        `SELECT * FROM learning_jobs
         WHERE scope=? AND attempts < max_attempts
           AND (status IN ('queued','deferred') OR (status='leased' AND lease_expires_at <= ?))
         ORDER BY created_at ASC LIMIT 1`,
      ).get(scope, nowMs)
      if (!candidate) return undefined
      const res = db.run(
        `UPDATE learning_jobs
         SET status='leased', attempts=attempts+1, lease_owner=?, lease_expires_at=?, updated_at=?
         WHERE id=? AND status=?`,
        [leaseOwner, nowMs + leaseMs, nowMs, candidate.id, candidate.status],
      )
      if (res.changes === 0) return undefined
      const row = db.query<JobRow, [string]>('SELECT * FROM learning_jobs WHERE id=?').get(candidate.id)
      return row ? toJob(row) : undefined
    }).immediate()
  }

  function completeReflection(
    jobId: string,
    leaseOwner: string,
    input: Parameters<typeof procOps.upsertProcedureWithEvidence>[0],
    nowMs: number,
  ): boolean {
    return db.transaction(() => {
      const owned = db.query(
        `SELECT 1 FROM learning_jobs WHERE scope=? AND id=? AND status='leased'
         AND lease_owner=? AND lease_expires_at>?`,
      ).get(input.scope, jobId, leaseOwner, nowMs)
      if (!owned) return false
      procOps.upsertProcedureWithEvidence(input)
      finishJob(input.scope, jobId, leaseOwner, { status: 'completed', lastErrorCode: null, nowMs })
      return true
    }).immediate()
  }

  function finishJob(
    scope: string,
    jobId: string,
    leaseOwner: string,
    update: { status: 'completed' | 'deferred' | 'failed' | 'cancelled'; lastErrorCode?: string | null; nowMs?: number },
  ): boolean {
    assertScope(scope)
    const nowMs = update.nowMs ?? Date.now()
    const res = db.run(
      `UPDATE learning_jobs
       SET status=CASE WHEN ?='deferred' AND attempts >= max_attempts THEN 'failed' ELSE ? END,
           lease_owner=NULL, lease_expires_at=NULL, last_error_code=?, updated_at=?
       WHERE scope=? AND id=? AND lease_owner=?`,
      [update.status, update.status, update.lastErrorCode ?? null, nowMs, scope, jobId, leaseOwner],
    )
    return res.changes > 0
  }

  function listJobs(scope: string, limit = 20): LearningJobRecord[] {
    assertScope(scope)
    return db.query<JobRow, [string, number]>(
      'SELECT * FROM learning_jobs WHERE scope=? ORDER BY updated_at DESC LIMIT ?',
    ).all(scope, Math.min(Math.max(limit, 1), 50)).map(toJob)
  }

  function hasProactiveNotice(scope: string, taskKey: string, noticeKey: string): boolean {
    assertScope(scope)
    const row = db.query<{ seen: number }, [string, string, string]>(
      'SELECT 1 AS seen FROM proactive_notices WHERE scope=? AND task_key=? AND notice_key=?',
    ).get(scope, taskKey, noticeKey)
    return row?.seen === 1
  }

  function recordProactiveNotice(scope: string, taskKey: string, noticeKey: string, nowMs = Date.now()): void {
    assertScope(scope)
    db.run(
      'INSERT OR IGNORE INTO proactive_notices(scope, task_key, notice_key, created_at) VALUES(?,?,?,?)',
      [scope, taskKey, noticeKey, nowMs],
    )
  }

  function onScopeForget(scope: string, nowMs = Date.now()): void {
    assertScope(scope)
    const gen = scopeGeneration(scope)
    db.run(
      `UPDATE learning_jobs
       SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, last_error_code='forgotten', updated_at=?
       WHERE scope=? AND status IN ('queued','deferred','leased') AND scope_generation < ?`,
      [nowMs, scope, gen],
    )
    procOps.reconcileForgottenProcedures(scope, nowMs)
  }

  function runRetention(
    scope: string,
    worktree: string,
    nowMs = Date.now(),
  ): {
    archivedCandidates: number
    purgedEpisodes: number
    purgedCheckpoints: number
    purgedNotices: number
    purgedJobs: number
  } {
    assertScope(scope)
    const cutoff30 = nowMs - 30 * DAY_MS
    const cutoff90 = nowMs - 90 * DAY_MS
    const archivedCandidates = db.run(
      "UPDATE procedures SET status='archived', updated_at=? WHERE scope=? AND status='candidate' AND updated_at < ?",
      [nowMs, scope, cutoff30],
    ).changes
    const purgedEpisodes = db.run(
      'DELETE FROM episodes WHERE scope=? AND created_at < ?',
      [scope, cutoff90],
    ).changes
    const expired = db.query<{ id: string }, [string, string, number, number]>(
      `SELECT id FROM checkpoints WHERE scope=? AND worktree=? AND ((status='completed' AND updated_at < ?)
        OR (card_kind='session_card' AND expires_at<=?))`,
    ).all(scope, worktree, cutoff30, nowMs)
    for (const row of expired) purgeAuxiliaryDecision(wrapBunDatabase(db), scope, 'checkpoint', row.id)
    const purgedCheckpoints = db.run(
      `DELETE FROM checkpoints WHERE scope=? AND worktree=? AND ((status='completed' AND updated_at < ?)
        OR (card_kind='session_card' AND expires_at<=?))`,
      [scope, worktree, cutoff30, nowMs],
    ).changes
    if (purgedCheckpoints) purgeFtsShadowTables(wrapBunDatabase(db))
    const purgedNotices = db.run(
      'DELETE FROM proactive_notices WHERE scope=? AND created_at < ?',
      [scope, cutoff30],
    ).changes
    const purgedJobs = db.run(
      "DELETE FROM learning_jobs WHERE scope=? AND status IN ('completed','failed','cancelled') AND updated_at < ?",
      [scope, cutoff30],
    ).changes
    return {
      archivedCandidates,
      purgedEpisodes,
      purgedCheckpoints,
      purgedNotices,
      purgedJobs,
    }
  }

  return {
    learningRevision,
    scopeGeneration,
    isSourceExcluded,
    getSettings,
    updateSettings,
    recordEpisode,
    findLatestFailedEpisode,
    markEpisodeRecovered,
    countEpisodes,
    listProcedures: procOps.listProcedures,
    getProcedure: procOps.getProcedure,
    getProcedureByKey: procOps.getProcedureByKey,
    upsertProcedureWithEvidence: procOps.upsertProcedureWithEvidence,
    invalidateProcedure: procOps.invalidateProcedure,
    enqueueJob,
    claimNextJob,
    completeReflection,
    finishJob,
    listJobs,
    hasProactiveNotice,
    recordProactiveNotice,
    onScopeForget,
    runRetention,
  }
}
