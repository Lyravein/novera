import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'

export const INFERENCE_MODES = ['auto', 'custom', 'local', 'offline'] as const
export type InferenceMode = (typeof INFERENCE_MODES)[number]

export const PROCEDURE_STATUSES = ['candidate', 'active', 'quarantined', 'invalidated', 'archived'] as const
export type ProcedureStatus = (typeof PROCEDURE_STATUSES)[number]

export const JOB_STATUSES = ['queued', 'leased', 'deferred', 'completed', 'failed', 'cancelled'] as const
export type LearningJobStatus = (typeof JOB_STATUSES)[number]

export type LearningSettings = {
  scope: string
  inferenceMode: InferenceMode
  customModel: string | null
  paused: boolean
  localOnlyDisclosure: boolean
  updatedAt: number
}

export type EpisodeRecord = {
  id: string
  scope: string
  worktree: string
  taskKey: string
  source: string
  category: string
  situation: string
  attempted: string
  failureKind: string | null
  recovery: string | null
  outcome: 'failed' | 'recovered' | 'succeeded'
  verified: boolean
  createdAt: number
  updatedAt: number
}

export type ProcedureRecord = {
  id: string
  scope: string
  key: string
  category: string
  title: string
  guidance: string
  triggerTerms: string[]
  applicability: string
  status: ProcedureStatus
  confidence: number
  verifiedTasks: number
  reuseSuccesses: number
  reuseFailures: number
  lastVerifiedAt: number
  createdAt: number
  updatedAt: number
}

export type LearningJobRecord = {
  id: string
  scope: string
  workKey: string
  kind: 'reflect' | 'retention'
  payload: string
  status: LearningJobStatus
  attempts: number
  maxAttempts: number
  leaseOwner: string | null
  leaseExpiresAt: number | null
  scopeGeneration: number
  lastErrorCode: string | null
  createdAt: number
  updatedAt: number
}

type SettingsRow = {
  scope: string
  inference_mode: InferenceMode
  custom_model: string | null
  paused: number
  local_only_disclosure: number
  updated_at: number
}

type EpisodeRow = {
  id: string
  scope: string
  worktree: string
  task_key: string
  source: string
  category: string
  situation: string
  attempted: string
  failure_kind: string | null
  recovery: string | null
  outcome: 'failed' | 'recovered' | 'succeeded'
  verified: number
  created_at: number
  updated_at: number
}

type ProcedureRow = {
  id: string
  scope: string
  key: string
  category: string
  title: string
  guidance: string
  trigger_terms: string
  applicability: string
  status: ProcedureStatus
  confidence: number
  verified_tasks: number
  reuse_successes: number
  reuse_failures: number
  last_verified_at: number
  created_at: number
  updated_at: number
}

type JobRow = {
  id: string
  scope: string
  work_key: string
  kind: 'reflect' | 'retention'
  payload: string
  status: LearningJobStatus
  attempts: number
  max_attempts: number
  lease_owner: string | null
  lease_expires_at: number | null
  scope_generation: number
  last_error_code: string | null
  created_at: number
  updated_at: number
}

const DAY_MS = 24 * 60 * 60 * 1000

function parseTerms(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((t): t is string => typeof t === 'string')
  } catch {
    return []
  }
}

function toEpisode(row: EpisodeRow): EpisodeRecord {
  return {
    id: row.id,
    scope: row.scope,
    worktree: row.worktree,
    taskKey: row.task_key,
    source: row.source,
    category: row.category,
    situation: row.situation,
    attempted: row.attempted,
    failureKind: row.failure_kind,
    recovery: row.recovery,
    outcome: row.outcome,
    verified: row.verified === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toProcedure(row: ProcedureRow): ProcedureRecord {
  return {
    id: row.id,
    scope: row.scope,
    key: row.key,
    category: row.category,
    title: row.title,
    guidance: row.guidance,
    triggerTerms: parseTerms(row.trigger_terms),
    applicability: row.applicability,
    status: row.status,
    confidence: row.confidence,
    verifiedTasks: row.verified_tasks,
    reuseSuccesses: row.reuse_successes,
    reuseFailures: row.reuse_failures,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toJob(row: JobRow): LearningJobRecord {
  return {
    id: row.id,
    scope: row.scope,
    workKey: row.work_key,
    kind: row.kind,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    scopeGeneration: row.scope_generation,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export type LearningStore = ReturnType<typeof createLearningStore>

export function createLearningStore(db: Database) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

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

  function listProcedures(
    scope: string,
    opts?: { statuses?: readonly ProcedureStatus[]; limit?: number },
  ): ProcedureRecord[] {
    assertScope(scope)
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 50)
    if (opts?.statuses && opts.statuses.length > 0) {
      const placeholders = opts.statuses.map(() => '?').join(',')
      const rows = db.prepare<ProcedureRow, Array<string | number>>(
        `SELECT * FROM procedures WHERE scope=? AND status IN (${placeholders})
         ORDER BY confidence DESC, verified_tasks DESC, updated_at DESC LIMIT ?`,
      ).all(scope, ...opts.statuses, limit)
      return rows.map(toProcedure)
    }
    return db.query<ProcedureRow, [string, number]>(
      `SELECT * FROM procedures WHERE scope=?
       ORDER BY confidence DESC, verified_tasks DESC, updated_at DESC LIMIT ?`,
    ).all(scope, limit).map(toProcedure)
  }

  function getProcedure(scope: string, id: string): ProcedureRecord | undefined {
    assertScope(scope)
    const row = db.query<ProcedureRow, [string, string]>(
      'SELECT * FROM procedures WHERE scope=? AND id=?',
    ).get(scope, id)
    return row ? toProcedure(row) : undefined
  }

  function getProcedureByKey(scope: string, key: string): ProcedureRecord | undefined {
    assertScope(scope)
    const row = db.query<ProcedureRow, [string, string]>(
      'SELECT * FROM procedures WHERE scope=? AND key=?',
    ).get(scope, key)
    return row ? toProcedure(row) : undefined
  }

  function recomputeProcedureStats(scope: string, procId: string, lastOutcome: 'verified' | 'failed', nowMs: number): ProcedureRecord {
    const counts = db.query<{ vt: number; rs: number; rf: number }, [string, string]>(
      `SELECT
        count(DISTINCT CASE WHEN outcome='verified' THEN task_key END) AS vt,
        sum(CASE WHEN outcome='verified' THEN 1 ELSE 0 END) AS rs,
        sum(CASE WHEN outcome='failed' THEN 1 ELSE 0 END) AS rf
       FROM procedure_evidence WHERE scope=? AND procedure_id=?`,
    ).get(scope, procId)
    const vt = counts?.vt ?? 0
    const rs = counts?.rs ?? 0
    const rf = counts?.rf ?? 0

    const current = getProcedure(scope, procId)!
    let status = current.status
    let confidence = current.confidence

    if (lastOutcome === 'failed') {
      if ((status === 'candidate' && rf >= 1) || rf >= 2 || rf >= vt) {
        status = 'invalidated'
        confidence = Math.max(0.1, Number((confidence - 0.35).toFixed(2)))
      }
    } else if (status !== 'invalidated' && status !== 'archived') {
      if (vt >= 2) {
        status = 'active'
        confidence = Math.min(0.95, Number((0.55 + 0.15 * vt).toFixed(2)))
      } else {
        status = 'candidate'
        confidence = 0.55
      }
    }

    db.run(
      `UPDATE procedures
       SET status=?, confidence=?, verified_tasks=?, reuse_successes=?, reuse_failures=?,
           last_verified_at=?, updated_at=?
       WHERE scope=? AND id=?`,
      [
        status,
        confidence,
        vt,
        rs,
        rf,
        lastOutcome === 'verified' ? nowMs : current.lastVerifiedAt,
        nowMs,
        scope,
        procId,
      ],
    )

    if (lastOutcome === 'verified' && (status === 'candidate' || status === 'active')) {
      const peers = db.query<ProcedureRow, [string, string, string, string]>(
        `SELECT * FROM procedures
         WHERE scope=? AND category=? AND applicability=? AND id != ?
           AND status IN ('candidate','active','quarantined')`,
      ).all(scope, current.category, current.applicability, procId)
      for (const peer of peers) {
        if (peer.verified_tasks === vt && vt > 0 && rf === 0 && peer.reuse_failures === 0) {
          db.run("UPDATE procedures SET status='quarantined', updated_at=? WHERE scope=? AND id IN (?,?)", [
            nowMs,
            scope,
            procId,
            peer.id,
          ])
        } else if (vt > peer.verified_tasks && peer.status === 'quarantined') {
          db.run("UPDATE procedures SET status='archived', updated_at=? WHERE scope=? AND id=?", [
            nowMs,
            scope,
            peer.id,
          ])
        }
      }
    }

    return getProcedure(scope, procId)!
  }

  function upsertProcedureWithEvidence(input: {
    scope: string
    key: string
    category: string
    title: string
    guidance: string
    triggerTerms: readonly string[]
    applicability: string
    source: string
    taskKey: string
    outcome: 'verified' | 'failed'
    nowMs?: number
  }): ProcedureRecord | undefined {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    let proc = getProcedureByKey(input.scope, input.key)
    if (!proc) {
      if (input.outcome === 'failed') return undefined
      const id = randomUUID()
      db.run(
        `INSERT INTO procedures(
          id, scope, key, category, title, guidance, trigger_terms, applicability,
          status, confidence, verified_tasks, reuse_successes, reuse_failures,
          last_verified_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,'candidate',0.55,0,0,0,?,?,?)`,
        [
          id,
          input.scope,
          input.key,
          input.category,
          input.title,
          input.guidance,
          JSON.stringify([...input.triggerTerms]),
          input.applicability,
          nowMs,
          nowMs,
          nowMs,
        ],
      )
      proc = getProcedure(input.scope, id)!
    } else if (input.outcome === 'verified' && proc.status !== 'invalidated' && proc.status !== 'archived') {
      db.run(
        'UPDATE procedures SET title=?, guidance=?, trigger_terms=?, updated_at=? WHERE scope=? AND id=?',
        [input.title, input.guidance, JSON.stringify([...input.triggerTerms]), nowMs, input.scope, proc.id],
      )
    }

    db.run(
      'INSERT OR IGNORE INTO procedure_evidence(scope, procedure_id, source, task_key, outcome, created_at) VALUES(?,?,?,?,?,?)',
      [input.scope, proc.id, input.source, input.taskKey, input.outcome, nowMs],
    )
    return recomputeProcedureStats(input.scope, proc.id, input.outcome, nowMs)
  }

  function invalidateProcedure(scope: string, id: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const res = db.run(
      "UPDATE procedures SET status='invalidated', confidence=0.1, updated_at=? WHERE scope=? AND id=? AND status != 'invalidated'",
      [nowMs, scope, id],
    )
    return res.changes > 0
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
    const affected = db.query<{ procedure_id: string }, [string]>(
      `SELECT DISTINCT pe.procedure_id FROM procedure_evidence pe
       JOIN exclusions ex ON ex.scope=pe.scope AND ex.source=pe.source
       WHERE pe.scope=?`,
    ).all(scope)
    if (affected.length === 0) return
    db.run(
      `DELETE FROM procedure_evidence WHERE scope=? AND source IN (SELECT source FROM exclusions WHERE scope=?)`,
      [scope, scope],
    )
    for (const { procedure_id } of affected) {
      const current = getProcedure(scope, procedure_id)
      if (!current) continue
      const counts = db.query<{ vt: number; rs: number; rf: number }, [string, string]>(
        `SELECT
          count(DISTINCT CASE WHEN outcome='verified' THEN task_key END) AS vt,
          coalesce(sum(CASE WHEN outcome='verified' THEN 1 ELSE 0 END), 0) AS rs,
          coalesce(sum(CASE WHEN outcome='failed' THEN 1 ELSE 0 END), 0) AS rf
         FROM procedure_evidence WHERE scope=? AND procedure_id=?`,
      ).get(scope, procedure_id)
      const vt = counts?.vt ?? 0
      const rs = counts?.rs ?? 0
      const rf = counts?.rf ?? 0

      let status = current.status
      let confidence = current.confidence
      if (vt === 0) {
        status = 'invalidated'
        confidence = 0.1
      } else if (status !== 'invalidated' && status !== 'archived') {
        if (vt < 2 && status === 'active') {
          status = 'candidate'
        }
        if ((status === 'candidate' && rf >= 1) || rf >= 2 || rf >= vt) {
          status = 'invalidated'
          confidence = 0.1
        } else {
          confidence = vt >= 2 ? Math.min(0.95, Number((0.55 + 0.15 * vt).toFixed(2))) : 0.55
        }
      }

      db.run(
        `UPDATE procedures
         SET status=?, confidence=?, verified_tasks=?, reuse_successes=?, reuse_failures=?, updated_at=?
         WHERE scope=? AND id=?`,
        [status, confidence, vt, rs, rf, nowMs, scope, procedure_id],
      )
    }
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
    const purgedCheckpoints = db.run(
      "DELETE FROM checkpoints WHERE scope=? AND worktree=? AND status='completed' AND updated_at < ?",
      [scope, worktree, cutoff30],
    ).changes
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
    listProcedures,
    getProcedure,
    getProcedureByKey,
    upsertProcedureWithEvidence,
    invalidateProcedure,
    enqueueJob,
    claimNextJob,
    finishJob,
    listJobs,
    hasProactiveNotice,
    recordProactiveNotice,
    onScopeForget,
    runRetention,
  }
}
