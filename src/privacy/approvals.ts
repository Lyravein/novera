import { createHash, randomUUID } from 'node:crypto'
import {
  exportScopeToZip,
  listBackups,
  readArchiveBytes,
  stageRestoreArchive,
  type BackupFileInfo,
} from '../backup/archive.js'
import { buildDashboardStats, type DashboardStats } from '../diagnostics/report.js'
import type { InstalledSkillRef, ValidatedSkillDraft } from '../skills/validator.js'
import type { BackupStore, RestoreMode, RestoreResult } from '../storage/backup-store.js'
import type { SanitizedCheckpointDraft } from '../continuity/checkpoint.js'
import type { CheckpointRecord, ContinuityStore, ImportCursorRecord } from '../storage/continuity-store.js'
import type { CreateGrantInput, DataClass, DisclosureGrant, DisclosurePurpose, GrantStore } from '../storage/grants.js'
import type {
  LearningJobRecord,
  LearningSettings,
  LearningStore,
  ProcedureRecord,
} from '../storage/learning-store.js'
import type { MetricsStore } from '../storage/metrics-store.js'
import type { MemoryKind, PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import type {
  SkillCompanionRecord,
  SkillRecord,
  SkillSettings,
  SkillStore,
  SkillVersionRecord,
} from '../storage/skill-store.js'
import {
  commitContinuityAction,
  isContinuityAction,
  previewContinuityAction,
  type ContinuityApprovalAction,
} from './continuity-actions.js'
import { validateDestination, validateMemoryBody } from './filter.js'
import {
  commitLearningAction,
  isLearningAction,
  previewLearningAction,
  type LearningApprovalAction,
} from './learning-actions.js'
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

export type ScopeKind = 'project' | 'global'

export type ApprovalAction =
  | { type: 'remember'; scopeKind: ScopeKind; allowGlobal?: boolean; kind: MemoryKind; body: string }
  | { type: 'edit'; scopeKind: ScopeKind; allowGlobal?: boolean; fact: string; body: string }
  | { type: 'forget'; scopeKind: ScopeKind; allowGlobal?: boolean; fact: string }
  | {
      type: 'grant.create'
      scopeKind: ScopeKind
      allowGlobal?: boolean
      purpose: DisclosurePurpose
      destination: string
      dataClasses: readonly DataClass[]
      historical: boolean
      expiresAt?: number | null
    }
  | { type: 'grant.revoke'; scopeKind: ScopeKind; allowGlobal?: boolean; grantId: string }
  | { type: 'backup.export'; scopeKind: ScopeKind; allowGlobal?: boolean }
  | {
      type: 'backup.restore'
      scopeKind: ScopeKind
      allowGlobal?: boolean
      archiveName: string
      mode: RestoreMode
      kinds?: readonly MemoryKind[]
    }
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
    'scopeRevision' | 'list' | 'search' | 'getByFact' | 'remember' | 'edit' | 'forget' | 'runImmediate'
  >
  grants: Pick<GrantStore, 'policyRevision' | 'listActive' | 'get' | 'create' | 'revoke'>
  backup?: BackupStore
  continuity?: ContinuityStore
  learning?: LearningStore
  skills?: SkillStore
  metrics?: MetricsStore
  skillsRootDir?: () => string
  getInstalledManualSkills?: () => readonly InstalledSkillRef[]
  worktree?: string
  now?: () => number
  ttlMs?: number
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

  function resolveTargetScope(
    projectScope: string,
    scopeKind: ScopeKind,
    allowGlobal?: boolean,
  ): string | undefined {
    if (scopeKind === 'project') return projectScope
    if (scopeKind === 'global' && allowGlobal === true) return GLOBAL_SCOPE
    return undefined
  }

  function readList(
    viewer: TrustedViewer,
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean; limit?: number; offset?: number },
  ): ApprovalResult<{ items: PrivateMemoryItem[]; total: number }> {
    if (!isChannelActive(viewer)) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    const offset = Math.max(input.offset ?? 0, 0)
    return { ok: true, data: deps.privateStore.list(scope, { limit, offset }) }
  }

  function readSearch(
    viewer: TrustedViewer,
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean; query: string; limit?: number },
  ): ApprovalResult<{ items: PrivateMemoryItem[] }> {
    if (!isChannelActive(viewer)) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    return { ok: true, data: { items: deps.privateStore.search(scope, input.query, { limit }) } }
  }

  function readGrants(
    viewer: TrustedViewer,
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean },
  ): ApprovalResult<{ grants: DisclosureGrant[] }> {
    if (!isChannelActive(viewer)) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    return { ok: true, data: { grants: deps.grants.listActive(scope, now()) } }
  }

  function readBackups(
    viewer: TrustedViewer,
    projectScope: string,
  ): ApprovalResult<{ backups: BackupFileInfo[] }> {
    if (!isChannelActive(viewer) || !deps.backup || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return { ok: true, data: { backups: listBackups(deps.backup.backupsDir()) } }
  }

  function readCheckpoints(
    viewer: TrustedViewer,
    projectScope: string,
    input: { includeCompleted?: boolean; limit?: number },
  ): ApprovalResult<{ checkpoints: CheckpointRecord[] }> {
    if (!isChannelActive(viewer) || !deps.continuity || !deps.worktree || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: {
        checkpoints: deps.continuity.listCheckpoints(projectScope, deps.worktree, {
          includeCompleted: input.includeCompleted,
          limit: input.limit,
        }),
      },
    }
  }

  function readBootstrap(
    viewer: TrustedViewer,
    projectScope: string,
  ): ApprovalResult<{ cursor: ImportCursorRecord | null }> {
    if (!isChannelActive(viewer) || !deps.continuity || !deps.worktree || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: { cursor: deps.continuity.getImportCursor(projectScope, deps.worktree) ?? null },
    }
  }

  function readLearning(
    viewer: TrustedViewer,
    projectScope: string,
  ): ApprovalResult<{
    settings: LearningSettings
    procedures: ProcedureRecord[]
    jobs: LearningJobRecord[]
    episodeCount: number
  }> {
    if (!isChannelActive(viewer) || !deps.learning || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: {
        settings: deps.learning.getSettings(projectScope),
        procedures: deps.learning.listProcedures(projectScope, { limit: 30 }),
        jobs: deps.learning.listJobs(projectScope, 20),
        episodeCount: deps.learning.countEpisodes(projectScope),
      },
    }
  }

  function readSkills(
    viewer: TrustedViewer,
    projectScope: string,
    input: { includeDisabled?: boolean },
  ): ApprovalResult<{
    settings: SkillSettings
    skills: SkillRecord[]
    companions: SkillCompanionRecord[]
    manualSkillIds: string[]
  }> {
    if (!isChannelActive(viewer) || !deps.skills || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: {
        settings: deps.skills.getSkillSettings(projectScope),
        skills: deps.skills.listSkills(projectScope, { includeDisabled: input.includeDisabled, limit: 50 }),
        companions: deps.skills.listCompanions(projectScope, { limit: 50 }),
        manualSkillIds: (deps.getInstalledManualSkills?.() ?? []).map((m) => m.id),
      },
    }
  }

  function readStats(
    viewer: TrustedViewer,
    projectScope: string,
  ): ApprovalResult<DashboardStats> {
    if (!isChannelActive(viewer) || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: buildDashboardStats({
        scope: projectScope,
        worktree: deps.worktree,
        privateStore: deps.privateStore,
        grants: deps.grants,
        continuity: deps.continuity,
        learning: deps.learning,
        skills: deps.skills,
        metrics: deps.metrics,
        nowMs: now(),
      }),
    }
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
    } else if (action.type === 'remember') {
      const checked = validateMemoryBody(action.body)
      if (!checked.ok) {
        return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
      }
      normalizedAction = { ...action, body: checked.body }
      summary = `Save ${action.kind} in ${action.scopeKind} scope`
      consequences = 'Stores sanitized text in local SQLite and indexes it for scoped retrieval.'
    } else if (action.type === 'edit') {
      const checked = validateMemoryBody(action.body)
      if (!checked.ok) {
        return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
      }
      const existing = deps.privateStore.getByFact(resolvedScope, action.fact)
      if (!existing) return { ok: false, code: 'unavailable' }
      normalizedAction = { ...action, body: checked.body }
      summary = `Update memory ${action.fact} in ${action.scopeKind} scope`
      consequences = 'Supersedes the previous revision and updates the FTS index atomically.'
    } else if (action.type === 'forget') {
      const existing = deps.privateStore.getByFact(resolvedScope, action.fact)
      if (!existing) return { ok: false, code: 'unavailable' }
      summary = `Forget memory ${action.fact} in ${action.scopeKind} scope`
      consequences = 'Deletes all revisions, removes search entries, and blocks source re-import.'
    } else if (action.type === 'grant.create') {
      const destination = validateDestination(action.destination)
      if (!destination || action.dataClasses.length === 0) {
        return { ok: false, code: 'invalid' }
      }
      normalizedAction = { ...action, destination }
      summary = `Grant ${action.purpose} disclosure to ${destination} (${action.scopeKind})`
      consequences = action.historical
        ? 'Allows outbound disclosure including historical records until revoked or expired.'
        : 'Allows outbound disclosure for future eligible records until revoked or expired.'
    } else if (action.type === 'grant.revoke') {
      const existing = deps.grants.get(resolvedScope, action.grantId)
      if (!existing || existing.revokedAt !== null) {
        return { ok: false, code: 'unavailable' }
      }
      summary = `Revoke ${existing.purpose} grant for ${existing.destination}`
      consequences = 'Immediately blocks pending or future outbound disclosure under this grant.'
    } else if (action.type === 'backup.export') {
      if (!deps.backup) return { ok: false, code: 'unavailable' }
      const { total } = deps.privateStore.list(resolvedScope, { limit: 1, offset: 0 })
      summary = `Export ${total} ${action.scopeKind} memories to ZIP`
      consequences = 'Writes a 0600 ZIP archive excluding grants, approvals, and secrets.'
    } else if (action.type === 'backup.restore') {
      if (!deps.backup) return { ok: false, code: 'unavailable' }
      const staged = stageRestoreArchive(
        deps.backup,
        resolvedScope,
        action.archiveName,
        action.mode,
        action.kinds,
      )
      if (!staged.ok) return { ok: false, code: staged.code }
      archiveSha256 = staged.staged.archiveSha256
      const c = staged.staged.summaryCounts
      summary = `Restore ${c.toImport} memories (${action.mode}) into ${action.scopeKind} scope`
      consequences = action.mode === 'replace'
        ? 'Takes pre-restore snapshot, replaces scope memories, preserves exclusions and grants.'
        : `Takes pre-restore snapshot, skips ${c.skippedExcluded} excluded and ${c.skippedDuplicate} duplicate items.`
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
        const ts = now()
        const act = plan.action
        if (isContinuityAction(act)) {
          if (!deps.continuity || !deps.worktree) throw new Error('Continuity unavailable')
          const committed = commitContinuityAction({
            continuity: deps.continuity,
            worktree: deps.worktree,
            resolvedScope: plan.resolvedScope,
            action: act,
            sanitizedDraft: plan.sanitizedDraft,
            nowMs: ts,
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
            nowMs: ts,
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
            nowMs: ts,
          })
          if (!committed) throw new StalePlanError()
          return { committed: true as const, ...committed }
        }
        if (act.type === 'remember') {
          const item = deps.privateStore.remember(plan.resolvedScope, { kind: act.kind, body: act.body }, ts)
          return { committed: true as const, item }
        }
        if (act.type === 'edit') {
          const item = deps.privateStore.edit(plan.resolvedScope, act.fact, act.body, ts)
          if (!item) throw new StalePlanError()
          return { committed: true as const, item }
        }
        if (act.type === 'forget') {
          const forgotten = deps.privateStore.forget(plan.resolvedScope, act.fact)
          if (!forgotten) throw new StalePlanError()
          deps.learning?.onScopeForget(plan.resolvedScope, ts)
          const reloadSkills = deps.skills?.onScopeForget(plan.resolvedScope, ts) ?? false
          return { committed: true as const, forgotten, reloadSkills }
        }
        if (act.type === 'grant.create') {
          const createInput: CreateGrantInput = {
            scope: plan.resolvedScope,
            purpose: act.purpose,
            destination: act.destination,
            dataClasses: act.dataClasses,
            historical: act.historical,
            expiresAt: act.expiresAt,
          }
          const grant = deps.grants.create(createInput, ts)
          return { committed: true as const, grant }
        }
        if (act.type === 'grant.revoke') {
          const revoked = deps.grants.revoke(plan.resolvedScope, act.grantId, ts)
          if (!revoked) throw new StalePlanError()
          return { committed: true as const, revoked }
        }
        if (act.type === 'backup.export') {
          if (!deps.backup) throw new Error('Backup unavailable')
          const backup = exportScopeToZip(deps.backup, plan.resolvedScope, plan.scopeKind, ts)
          return { committed: true as const, backup }
        }
        if (!deps.backup || !plan.archiveSha256) throw new Error('Backup unavailable')
        const currentFile = readArchiveBytes(deps.backup.backupsDir(), act.archiveName)
        if (!currentFile || currentFile.sha256 !== plan.archiveSha256) {
          throw new StalePlanError()
        }
        const staged = stageRestoreArchive(
          deps.backup,
          plan.resolvedScope,
          act.archiveName,
          act.mode,
          act.kinds,
        )
        if (!staged.ok || staged.staged.archiveSha256 !== plan.archiveSha256) {
          throw new StalePlanError()
        }
        const restored = deps.backup.applyRestore({
          scope: plan.resolvedScope,
          mode: act.mode,
          kinds: act.kinds,
          records: staged.staged.records,
        })
        return { committed: true as const, restored }
      })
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
    readList,
    readSearch,
    readGrants,
    readBackups,
    readCheckpoints,
    readBootstrap,
    readLearning,
    readSkills,
    readStats,
    isAuthorized,
    preview,
    commit,
    cancel,
    registerChannel,
    revokeChannel,
    dispose,
  }
}
