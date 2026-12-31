import type { SanitizedCheckpointDraft } from '../continuity/checkpoint.js'
import type { InstalledSkillRef, ValidatedSkillDraft } from '../skills/validator.js'
import type { BackupStore } from '../storage/backup-store.js'
import type { ClaimsStore } from '../storage/claims-store.js'
import type { ContinuityStore } from '../storage/continuity-store.js'
import type { SqliteDb } from '../storage/db.js'
import type { GrantStore } from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { MetricsStore } from '../storage/metrics-store.js'
import type { PrivateMemoryStore } from '../storage/private-memory.js'
import type { ProjectScopeSummary, RelinkResult } from '../storage/project-relink.js'
import type { PurgeDeps } from '../storage/purge.js'
import type { SkillStore } from '../storage/skill-store.js'
import type { TraceReader } from './approval-reads.js'
import type { ContinuityApprovalAction } from './continuity-actions.js'
import type { LearningApprovalAction } from './learning-actions.js'
import type { MemoryApprovalAction, ScopeKind } from './memory-actions.js'
import type { SkillApprovalAction } from './skill-actions.js'

export type TrustedViewer = {
  viewerId: string
  channelId: string
  transport: 'local-owner-ipc' | 'simulated'
}

export type { ScopeKind }

export type ApprovalAction =
  | MemoryApprovalAction
  | ContinuityApprovalAction
  | LearningApprovalAction
  | SkillApprovalAction

export type ApprovalPreview = {
  planId: string
  planHash: string
  scopeKind: ScopeKind
  action: ApprovalAction['type']
  summary: string
  consequences: string
  expiresAt: number
}

export type ApprovalErrorCode = 'unavailable' | 'invalid' | 'rejected' | 'stale'

export type ApprovalResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ApprovalErrorCode }

export type PendingPlan = {
  planId: string
  planHash: string
  viewerId: string
  channelId: string
  projectScope: string
  resolvedScope: string
  scopeKind: ScopeKind
  scopeRevision: string
  policyRevision: number
  continuityRevision: string
  learningRevision: string
  skillRevision: string
  action: ApprovalAction
  expiresAt: number
  consumed: boolean
  archiveSha256?: string
  artifactRevision?: string
  sanitizedDraft?: SanitizedCheckpointDraft
  validatedSkill?: { draft: ValidatedSkillDraft; markdown: string; contentHash: string }
  companionTarget?: { targetSkillId: string; fingerprint: string; guidance: string; triggerTerms: string[] }
}

export type ApprovalDependencies = {
  privateStore: Pick<
    PrivateMemoryStore,
    'changeStamp' | 'resolveByOpaqueIds' | 'scopeRevision' | 'list' | 'search' | 'getByFact' | 'remember' | 'edit' | 'forget' | 'runImmediate'
  >
  grants: Pick<GrantStore, 'policyRevision' | 'listActive' | 'get' | 'create' | 'revoke'>
  backup?: BackupStore
  claims?: ClaimsStore
  continuity?: ContinuityStore
  learning?: LearningStore
  skills?: SkillStore
  metrics?: MetricsStore
  traceBuffer?: TraceReader
  skillsRootDir?: () => string
  skillsRoot?: string
  dataDir?: string
  db?: SqliteDb
  purge?: PurgeDeps
  getInstalledManualSkills?: () => readonly InstalledSkillRef[]
  listProjects?: (currentScopeId: string) => ProjectScopeSummary[]
  relinkScope?: (input: { fromScopeId: string; toScopeId: string; toWorktree: string; nowMs?: number }) => RelinkResult | undefined
  worktree?: string
  now?: () => number
  ttlMs?: number
  onScopeMutated?: (scope: string) => void
}
