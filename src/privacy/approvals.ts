import { createHash, randomUUID } from 'node:crypto'
import type { SanitizedCheckpointDraft } from '../continuity/checkpoint.js'
import type { InstalledSkillRef, ValidatedSkillDraft } from '../skills/validator.js'
import type { BackupStore, RestoreResult } from '../storage/backup-store.js'
import type { ClaimsStore } from '../storage/claims-store.js'
import type { CardsInput, ClaimsInput } from './approval-reads.js'
import type { CheckpointRecord, ContinuityStore, ImportCursorRecord } from '../storage/continuity-store.js'
import type { SqliteDb } from '../storage/db.js'
import type { DisclosureGrant, GrantStore } from '../storage/grants.js'
import type { LearningSettings, LearningStore } from '../storage/learning-store.js'
import type { MetricsStore } from '../storage/metrics-store.js'
import type { PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import type { ProjectScopeSummary, RelinkResult } from '../storage/project-relink.js'
import type { PurgeDeps } from '../storage/purge.js'
import type { SkillCompanionRecord, SkillRecord, SkillSettings, SkillStore, SkillVersionRecord } from '../storage/skill-store.js'
import { type AdmissionInput, type TraceReader, createApprovalReaders, resolveTargetScope } from './approval-reads.js'
import {
  commitContinuityAction,
  isContinuityAction,
  previewContinuityAction,
  type ContinuityApprovalAction,
} from './continuity-actions.js'
import {
  commitLearningAction,
  isLearningAction,
  previewLearningAction,
  type LearningApprovalAction,
} from './learning-actions.js'
import {
  commitMemoryAction,
  previewMemoryAction,
  type MemoryApprovalAction,
  type ScopeKind,
} from './memory-actions.js'
import {
  commitSkillAction,
  isSkillAction,
  previewSkillAction,
  type SkillApprovalAction,
} from './skill-actions.js'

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

type PendingPlan = {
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

class StalePlanError extends Error {
  constructor() {
    super('stale')
  }
}

export type ApprovalService = ReturnType<typeof createApprovalService>

export function createApprovalService(deps: {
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
}) {
  const now = deps.now ?? (() => Date.now())
  const ttlMs = deps.ttlMs ?? 60_000
  const activeChannels = new Set<string>()
  const plans = new Map<string, PendingPlan>()

  function pruneExpiredPlans(ts: number): void {
    for (const [id, plan] of plans) {
      if (plan.consumed || ts >= plan.expiresAt) {
        plans.delete(id)
      }
    }
  }

  function isChannelActive(viewer: TrustedViewer): boolean {
    return Boolean(viewer.viewerId && viewer.channelId && activeChannels.has(viewer.channelId))
  }

  function readersFor(viewer: TrustedViewer) {
    return createApprovalReaders({
      privateStore: deps.privateStore,
      grants: deps.grants,
      backup: deps.backup,
      claims: deps.claims,
      continuity: deps.continuity,
      learning: deps.learning,
      skills: deps.skills,
      metrics: deps.metrics,
      traceBuffer: deps.traceBuffer,
      getInstalledManualSkills: deps.getInstalledManualSkills,
      listProjects: deps.listProjects,
      worktree: deps.worktree,
      now,
      isAuthorized: () => isChannelActive(viewer),
    })
  }

  function isAuthorized(viewer: TrustedViewer): boolean {
    return isChannelActive(viewer)
  }

  function preview(
    viewer: TrustedViewer,
    projectScope: string,
    action: ApprovalAction,
  ): ApprovalResult<ApprovalPreview> {
    pruneExpiredPlans(now())
    if (!isChannelActive(viewer)) return { ok: false, code: 'unavailable' }
    const resolvedScope = resolveTargetScope(
      projectScope,
      action.scopeKind,
      'allowGlobal' in action ? action.allowGlobal : undefined,
    )
    if (!resolvedScope) return { ok: false, code: 'unavailable' }

    let normalizedAction: ApprovalAction = action
    let summary = ''
    let consequences = ''
    let archiveSha256: string | undefined
    let artifactRevision: string | undefined
    let sanitizedDraft: SanitizedCheckpointDraft | undefined
    let validatedSkill: { draft: ValidatedSkillDraft; markdown: string; contentHash: string } | undefined
    let companionTarget: { targetSkillId: string; fingerprint: string; guidance: string; triggerTerms: string[] } | undefined

    if (isContinuityAction(action)) {
      const checked = previewContinuityAction({
        continuity: deps.continuity,
        worktree: deps.worktree,
        resolvedScope,
        action,
      })
      if (!checked.ok) return { ok: false, code: checked.code }
      normalizedAction = checked.normalizedAction
      summary = checked.summary
      consequences = checked.consequences
      sanitizedDraft = checked.sanitizedDraft
    } else if (isLearningAction(action)) {
      const checked = previewLearningAction({
        learning: deps.learning,
        worktree: deps.worktree,
        resolvedScope,
        action,
      })
      if (!checked.ok) return { ok: false, code: checked.code }
      normalizedAction = checked.normalizedAction
      summary = checked.summary
      consequences = checked.consequences
    } else if (isSkillAction(action)) {
      const checked = previewSkillAction({
        skills: deps.skills,
        skillsRootDir: deps.skillsRootDir,
        getInstalledManualSkills: deps.getInstalledManualSkills,
        resolvedScope,
        action,
      })
      if (!checked.ok) return { ok: false, code: checked.code }
      normalizedAction = checked.normalizedAction
      summary = checked.summary
      consequences = checked.consequences
      validatedSkill = checked.validatedSkill
      companionTarget = checked.companionTarget
    } else {
      const checked = previewMemoryAction({
        claims: deps.claims,
        privateStore: deps.privateStore,
        grants: deps.grants,
        backup: deps.backup,
        listProjects: deps.listProjects,
        dataDir: deps.dataDir,
        db: deps.db,
        purge: deps.purge,
        resolvedScope,
        projectScope,
        action,
      })
      if (!checked.ok) return { ok: false, code: checked.code }
      normalizedAction = checked.normalizedAction
      summary = checked.summary
      consequences = checked.consequences
      archiveSha256 = checked.archiveSha256
      artifactRevision = checked.artifactRevision
    }

    const scopeRevision = deps.privateStore.scopeRevision(resolvedScope)
    const policyRevision = deps.grants.policyRevision(resolvedScope)
    const continuityRevision = deps.continuity && deps.worktree
      ? deps.continuity.continuityRevision(projectScope, deps.worktree)
      : ''
    const learningRevision = deps.learning ? deps.learning.learningRevision(projectScope) : ''
    const skillRevision = deps.skills ? deps.skills.skillRevision(projectScope) : ''
    const planHash = createHash('sha256')
      .update(JSON.stringify({
        action: normalizedAction,
        resolvedScope,
        scopeRevision,
        policyRevision,
        continuityRevision,
        learningRevision,
        skillRevision,
        archiveSha256: archiveSha256 ?? null,
        artifactRevision,
      }))
      .digest('hex')
    const planId = randomUUID()
    const expiresAt = now() + ttlMs

    plans.set(planId, {
      planId,
      planHash,
      viewerId: viewer.viewerId,
      channelId: viewer.channelId,
      projectScope,
      resolvedScope,
      scopeKind: action.scopeKind,
      scopeRevision,
      policyRevision,
      continuityRevision,
      learningRevision,
      skillRevision,
      action: normalizedAction,
      expiresAt,
      consumed: false,
      archiveSha256,
      artifactRevision,
      sanitizedDraft,
      validatedSkill,
      companionTarget,
    })

    return {
      ok: true,
      data: {
        planId,
        planHash,
        scopeKind: action.scopeKind,
        action: normalizedAction.type,
        summary,
        consequences,
        expiresAt,
      },
    }
  }

  function commit(
    viewer: TrustedViewer,
    projectScope: string,
    input: { planId: string; planHash: string },
  ): ApprovalResult<{
    committed: true
    item?: PrivateMemoryItem
    grant?: DisclosureGrant
    forgotten?: boolean
    revoked?: boolean
    backup?: { archiveName: string; archiveSha256: string; counts: { memories: number; evidence: number; projects: number } }
    restored?: RestoreResult
    relink?: RelinkResult
    checkpoint?: CheckpointRecord
    completed?: boolean
    bootstrap?: ImportCursorRecord
    settings?: LearningSettings
    invalidated?: boolean
    retention?: ReturnType<LearningStore['runRetention']>
    skillSettings?: SkillSettings
    skill?: SkillRecord
    skillVersion?: SkillVersionRecord
    companion?: SkillCompanionRecord
    reloadSkills?: boolean
  }> {
    const ts = now()
    pruneExpiredPlans(ts)
    const plan = plans.get(input.planId)
    if (
      !plan ||
      plan.consumed ||
      ts >= plan.expiresAt ||
      !isChannelActive(viewer) ||
      plan.viewerId !== viewer.viewerId ||
      plan.channelId !== viewer.channelId ||
      plan.projectScope !== projectScope ||
      plan.planHash !== input.planHash
    ) {
      if (plan && (plan.consumed || ts >= plan.expiresAt)) {
        plans.delete(input.planId)
      }
      return { ok: false, code: 'unavailable' }
    }

    // Consume synchronously before any work so concurrent duplicate submissions yield one effect.
    plan.consumed = true
    plans.delete(input.planId)

    try {
      // File deletion and WAL checkpoints must wait for the outermost COMMIT.
      const cleanup: Array<() => void> = []
      const data = deps.privateStore.runImmediate(() => {
        if (
          deps.privateStore.scopeRevision(plan.resolvedScope) !== plan.scopeRevision ||
          deps.grants.policyRevision(plan.resolvedScope) !== plan.policyRevision ||
          (deps.continuity && deps.worktree
            ? deps.continuity.continuityRevision(plan.projectScope, deps.worktree) !== plan.continuityRevision
            : false) ||
          (deps.learning ? deps.learning.learningRevision(plan.projectScope) !== plan.learningRevision : false) ||
          (deps.skills ? deps.skills.skillRevision(plan.projectScope) !== plan.skillRevision : false)
        ) {
          throw new StalePlanError()
        }
        const commitTs = now()
        const act = plan.action
        if (isContinuityAction(act)) {
          if (!deps.continuity || !deps.worktree) throw new Error('Continuity unavailable')
          const committed = commitContinuityAction({
            continuity: deps.continuity,
            worktree: deps.worktree,
            resolvedScope: plan.resolvedScope,
            action: act,
            sanitizedDraft: plan.sanitizedDraft,
            nowMs: commitTs,
          })
          if (!committed) throw new StalePlanError()
          return { committed: true as const, ...committed }
        }
        if (isLearningAction(act)) {
          if (!deps.learning || !deps.worktree) throw new Error('Learning unavailable')
          const committed = commitLearningAction({
            learning: deps.learning,
            worktree: deps.worktree,
            resolvedScope: plan.resolvedScope,
            action: act,
            nowMs: commitTs,
          })
          if (!committed) throw new StalePlanError()
          return { committed: true as const, ...committed }
        }
        if (isSkillAction(act)) {
          if (!deps.skills || !deps.skillsRootDir) throw new Error('Skills unavailable')
          const committed = commitSkillAction({
            skills: deps.skills,
            skillsRoot: deps.skillsRootDir(),
            resolvedScope: plan.resolvedScope,
            action: act,
            validatedSkill: plan.validatedSkill,
            companionTarget: plan.companionTarget,
            nowMs: commitTs,
          })
          if (!committed) throw new StalePlanError()
          return { committed: true as const, ...committed }
        }
        const committed = commitMemoryAction({
          claims: deps.claims,
          afterCommit: (fn) => cleanup.push(fn),
          privateStore: deps.privateStore,
          grants: deps.grants,
          backup: deps.backup,
          learning: deps.learning,
          skills: deps.skills,
          db: deps.db,
          dataDir: deps.dataDir,
          skillsRoot: deps.skillsRoot,
          purge: deps.purge,
          relinkScope: deps.relinkScope,
          worktree: deps.worktree,
          resolvedScope: plan.resolvedScope,
          scopeKind: plan.scopeKind,
          action: act,
          archiveSha256: plan.archiveSha256,
          artifactRevision: plan.artifactRevision,
          nowMs: commitTs,
        })
        if (!committed) throw new StalePlanError()
        return { committed: true as const, ...committed }
      })
      try {
        if (['edit', 'forget', 'claim.assert', 'claim.resolve', 'claim.unpin', 'purge.content', 'backup.restore', 'project.relink', 'grant.create', 'grant.revoke',
          'checkpoint.resume', 'checkpoint.complete', 'procedure.invalidate', 'retention.run'].includes(plan.action.type)) {
          deps.onScopeMutated?.(plan.resolvedScope)
        }
        if (plan.action.type === 'project.relink') deps.onScopeMutated?.(plan.action.sourceScopeId)
      } finally {
        for (const finish of cleanup) finish()
      }
      return { ok: true, data }
    } catch (error) {
      if (error instanceof StalePlanError) return { ok: false, code: 'stale' }
      return { ok: false, code: 'unavailable' }
    }
  }

  function cancel(viewer: TrustedViewer, planId: string): boolean {
    const plan = plans.get(planId)
    if (!plan || plan.viewerId !== viewer.viewerId || plan.channelId !== viewer.channelId) {
      return false
    }
    return plans.delete(planId)
  }

  function registerChannel(channelId: string): void {
    activeChannels.add(channelId)
  }

  function revokeChannel(channelId: string): void {
    activeChannels.delete(channelId)
    for (const [id, plan] of plans) {
      if (plan.channelId === channelId) plans.delete(id)
    }
  }

  function dispose(): void {
    activeChannels.clear()
    plans.clear()
  }

  return {
    readList: (v: TrustedViewer, ps: string, input: { scopeKind: ScopeKind; allowGlobal?: boolean; limit?: number; offset?: number }) =>
      readersFor(v).readList(ps, input),
    readSearch: (v: TrustedViewer, ps: string, input: { scopeKind: ScopeKind; allowGlobal?: boolean; query: string; limit?: number }) =>
      readersFor(v).readSearch(ps, input),
    readGrants: (v: TrustedViewer, ps: string, input: { scopeKind: ScopeKind; allowGlobal?: boolean }) =>
      readersFor(v).readGrants(ps, input),
    readBackups: (v: TrustedViewer, ps: string) => readersFor(v).readBackups(ps),
    readClaims: (v: TrustedViewer, ps: string, input: ClaimsInput) => readersFor(v).readClaims(ps, input),
    readSessionCards: (v: TrustedViewer, ps: string, input: CardsInput) => readersFor(v).readSessionCards(ps, input),
    readCheckpoints: (v: TrustedViewer, ps: string, input: { includeCompleted?: boolean; limit?: number }) =>
      readersFor(v).readCheckpoints(ps, input),
    readBootstrap: (v: TrustedViewer, ps: string) => readersFor(v).readBootstrap(ps),
    readLearning: (v: TrustedViewer, ps: string) => readersFor(v).readLearning(ps),
    readSkills: (v: TrustedViewer, ps: string, input: { includeDisabled?: boolean }) =>
      readersFor(v).readSkills(ps, input),
    readAdmission: (v: TrustedViewer, ps: string, input: AdmissionInput) => readersFor(v).readAdmission(ps, input),
    readStats: (v: TrustedViewer, ps: string) => readersFor(v).readStats(ps),
    readProjects: (v: TrustedViewer, ps: string) => readersFor(v).readProjects(ps),
    isAuthorized,
    preview,
    commit,
    cancel,
    registerChannel,
    revokeChannel,
    dispose,
  }
}
