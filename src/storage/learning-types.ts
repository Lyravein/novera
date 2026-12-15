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

export type SettingsRow = {
  scope: string
  inference_mode: InferenceMode
  custom_model: string | null
  paused: number
  local_only_disclosure: number
  updated_at: number
}

export type EpisodeRow = {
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

export type ProcedureRow = {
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

export type JobRow = {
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

export function parseTerms(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((t): t is string => typeof t === 'string')
  } catch {
    return []
  }
}

export function toEpisode(row: EpisodeRow): EpisodeRecord {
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

export function toProcedure(row: ProcedureRow): ProcedureRecord {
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

export function toJob(row: JobRow): LearningJobRecord {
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
