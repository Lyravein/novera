import { listBackups, type BackupFileInfo } from '../backup/archive.js'
import { buildDashboardStats, type DashboardStats } from '../diagnostics/report.js'
import type { InstalledSkillRef } from '../skills/validator.js'
import type { BackupStore } from '../storage/backup-store.js'
import type { CheckpointRecord, ContinuityStore, ImportCursorRecord } from '../storage/continuity-store.js'
import type { DisclosureGrant, GrantStore } from '../storage/grants.js'
import type {
  LearningJobRecord,
  LearningSettings,
  LearningStore,
  ProcedureRecord,
} from '../storage/learning-store.js'
import type { MetricsStore } from '../storage/metrics-store.js'
import { MEMORY_KINDS, type PrivateMemoryItem, type PrivateMemoryStore } from '../storage/private-memory.js'
import type { ProjectScopeSummary } from '../storage/project-relink.js'
import type { AdmissionTraceBuffer } from '../retrieval/admission-trace.js'
import { ABSTAIN_REASONS, DECISIONS, OUTCOMES, SURFACES, TRIGGERS, type AdmissionEventDraft, type AdmissionItemDraft } from '../storage/admission-types.js'
import { GLOBAL_SCOPE, isValidScope } from '../storage/scope.js'
import type {
  SkillCompanionRecord,
  SkillRecord,
  SkillSettings,
  SkillStore,
} from '../storage/skill-store.js'
import type { ScopeKind } from './memory-actions.js'
import type { ClaimRecord, ClaimsStore } from '../storage/claims-store.js'
import { buildSearchTerms } from '../retrieval/query.js'

export type ClaimsInput = { scopeKind: 'project' } & NonNullable<Parameters<ClaimsStore['listClaims']>[1]>
export type CardsInput = { scopeKind: 'project'; query?: string; limit?: number }

export type ApprovalReadResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' | 'stale' }

export function resolveTargetScope(
  projectScope: string,
  scopeKind: ScopeKind,
  allowGlobal?: boolean,
): string | undefined {
  if (scopeKind === 'project') return projectScope
  if (scopeKind === 'global' && allowGlobal === true) return GLOBAL_SCOPE
  return undefined
}

export type AdmissionInput = { scopeKind: 'project'; limit?: number; onlyAbstained?: boolean }
export type TraceReader = Pick<AdmissionTraceBuffer, 'listRecent'>
export type AdmissionView = Pick<AdmissionEventDraft, 'triggerKind' | 'outcome' | 'abstainReason' | 'queryTermCount' |
  'candidateCount' | 'selectedCount' | 'estimatedTokens' | 'budgetTokens' | 'latencyMs' | 'createdAt'> & {
  pending: boolean
  items: Array<Pick<AdmissionItemDraft, 'opaqueId' | 'surface' | 'decision' | 'score'> & { kind: string }>
}

export function createApprovalReaders(deps: {
  traceBuffer?: TraceReader
  privateStore: Pick<PrivateMemoryStore, 'list' | 'search' | 'resolveByOpaqueIds' | 'changeStamp'>
  grants: Pick<GrantStore, 'listActive'>
  backup?: BackupStore
  claims?: ClaimsStore
  continuity?: ContinuityStore
  learning?: LearningStore
  skills?: SkillStore
  metrics?: MetricsStore
  getInstalledManualSkills?: () => readonly InstalledSkillRef[]
  listProjects?: (currentScopeId: string) => ProjectScopeSummary[]
  worktree?: string
  now: () => number
  isAuthorized: () => boolean
}) {
  function readList(
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean; limit?: number; offset?: number },
  ): ApprovalReadResult<{ items: PrivateMemoryItem[]; total: number }> {
    if (!deps.isAuthorized()) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    const offset = Math.max(input.offset ?? 0, 0)
    return { ok: true, data: deps.privateStore.list(scope, { limit, offset }) }
  }

  function readSearch(
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean; query: string; limit?: number },
  ): ApprovalReadResult<{ items: PrivateMemoryItem[] }> {
    if (!deps.isAuthorized()) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    return { ok: true, data: { items: deps.privateStore.search(scope, input.query, { limit }) } }
  }

  function readGrants(
    projectScope: string,
    input: { scopeKind: ScopeKind; allowGlobal?: boolean },
  ): ApprovalReadResult<{ grants: DisclosureGrant[] }> {
    if (!deps.isAuthorized()) return { ok: false, code: 'unavailable' }
    const scope = resolveTargetScope(projectScope, input.scopeKind, input.allowGlobal)
    if (!scope) return { ok: false, code: 'unavailable' }
    return { ok: true, data: { grants: deps.grants.listActive(scope, deps.now()) } }
  }

  function readBackups(projectScope: string): ApprovalReadResult<{ backups: BackupFileInfo[] }> {
    if (!deps.isAuthorized() || !deps.backup || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return { ok: true, data: { backups: listBackups(deps.backup.backupsDir()) } }
  }

  function readClaims(scope: string, input: ClaimsInput): ApprovalReadResult<{ claims: ClaimRecord[] }> {
    if (!deps.isAuthorized() || !deps.claims || input.scopeKind !== 'project' || !isValidScope(scope) || scope === GLOBAL_SCOPE) {
      return { ok: false, code: 'unavailable' }
    }
    return { ok: true, data: { claims: deps.claims.listClaims(scope, input) } }
  }

  function readSessionCards(scope: string, input: CardsInput): ApprovalReadResult<{ cards: CheckpointRecord[] }> {
    if (!deps.isAuthorized() || !deps.continuity || !deps.worktree || input.scopeKind !== 'project' || !isValidScope(scope) || scope === GLOBAL_SCOPE) {
      return { ok: false, code: 'unavailable' }
    }
    const limit = input.limit ?? 20
    const nowMs = deps.now()
    const cards = input.query === undefined ? deps.continuity.listSessionCards(scope, deps.worktree, limit, nowMs)
      : deps.continuity.searchSessionCards(scope, deps.worktree, buildSearchTerms(input.query), { limit, nowMs }).map(row => row.card)
    return { ok: true, data: { cards } }
  }

  function readCheckpoints(
    projectScope: string,
    input: { includeCompleted?: boolean; limit?: number },
  ): ApprovalReadResult<{ checkpoints: CheckpointRecord[] }> {
    if (!deps.isAuthorized() || !deps.continuity || !deps.worktree || !projectScope) {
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

  function readBootstrap(projectScope: string): ApprovalReadResult<{ cursor: ImportCursorRecord | null }> {
    if (!deps.isAuthorized() || !deps.continuity || !deps.worktree || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      data: { cursor: deps.continuity.getImportCursor(projectScope, deps.worktree) ?? null },
    }
  }

  function readLearning(projectScope: string): ApprovalReadResult<{
    settings: LearningSettings
    procedures: ProcedureRecord[]
    jobs: LearningJobRecord[]
    episodeCount: number
  }> {
    if (!deps.isAuthorized() || !deps.learning || !projectScope) {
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
    projectScope: string,
    input: { includeDisabled?: boolean },
  ): ApprovalReadResult<{
    settings: SkillSettings
    skills: SkillRecord[]
    companions: SkillCompanionRecord[]
    manualSkillIds: string[]
  }> {
    if (!deps.isAuthorized() || !deps.skills || !projectScope) {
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

  function readAdmission(project: string, input: AdmissionInput): ApprovalReadResult<{ events: AdmissionView[] }> {
    const limit = input.limit ?? 10
    if (!deps.isAuthorized() || !deps.traceBuffer || !isValidScope(project) || project === GLOBAL_SCOPE ||
        input.scopeKind !== 'project' || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      return { ok: false, code: 'unavailable' }
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!deps.isAuthorized()) break
        const before = deps.privateStore.changeStamp?.()
        const page = deps.traceBuffer.listRecent(project, { limit, onlyAbstained: input.onlyAbstained })
        const events = admissionViews(project, page)
        if (!deps.isAuthorized()) break
        if (before === deps.privateStore.changeStamp?.()) return { ok: true, data: { events } }
      }
    } catch {
      // A busy or closed database must not expose a partial page.
    }
    return { ok: false, code: 'unavailable' }
  }

  function admissionViews(project: string, page: ReturnType<TraceReader['listRecent']>): AdmissionView[] {
    const kinds = new Map<string, string>()
    for (const scope of [project, GLOBAL_SCOPE]) {
      const ids = page.flatMap(event => event.items.filter(i => i.surface === 'memory' && i.sourceScope === scope &&
        /^m_[0-9a-f]{10}$/.test(i.opaqueId)).map(i => i.opaqueId))
      if (!ids.length) continue
      for (const [id, item] of deps.privateStore.resolveByOpaqueIds(scope, ids)) {
        if (MEMORY_KINDS.includes(item.kind)) kinds.set(scope + id, item.kind)
      }
    }
    const events: AdmissionView[] = []
    for (const row of page) {
      const { outcome, triggerKind, abstainReason, queryTermCount, candidateCount, selectedCount,
        estimatedTokens, budgetTokens, latencyMs, createdAt, pending } = row
      if (row.scope !== project || !OUTCOMES.includes(outcome) || !TRIGGERS.includes(triggerKind) ||
          (abstainReason !== null && !ABSTAIN_REASONS.includes(abstainReason)) ||
          ![queryTermCount, candidateCount, selectedCount, estimatedTokens, budgetTokens, latencyMs, createdAt]
            .every(n => Number.isSafeInteger(n) && n >= 0)) continue
      const items: AdmissionView['items'] = []
      for (const { surface, decision, sourceScope, opaqueId, score } of row.items) {
        if (!SURFACES.includes(surface) || !DECISIONS.includes(decision) || typeof opaqueId !== 'string' ||
            (score !== null && (!Number.isFinite(score) || score < 0 || score > 1))) continue
        const memory = surface === 'memory'
        if (sourceScope !== project && !(memory && sourceScope === GLOBAL_SCOPE)) continue
        const kind = memory ? kinds.get(sourceScope + opaqueId) : surface
        if (!kind || !(memory ? /^m_[0-9a-f]{10}$/ : /^a_[0-9a-f]{16}$/).test(opaqueId)) continue
        items.push({ opaqueId, surface, decision, score, kind })
      }
      events.push({ outcome, triggerKind, abstainReason, queryTermCount, candidateCount, selectedCount,
        estimatedTokens, budgetTokens, latencyMs, createdAt, pending, items })
    }
    return events
  }

  function readStats(projectScope: string): ApprovalReadResult<DashboardStats> {
    if (!deps.isAuthorized() || !projectScope) {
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
        nowMs: deps.now(),
      }),
    }
  }

  function readProjects(projectScope: string): ApprovalReadResult<{ projects: ProjectScopeSummary[] }> {
    if (!deps.isAuthorized() || !deps.listProjects || !projectScope) {
      return { ok: false, code: 'unavailable' }
    }
    return { ok: true, data: { projects: deps.listProjects(projectScope) } }
  }

  return {
    readList,
    readSearch,
    readGrants,
    readBackups,
    readClaims,
    readSessionCards,
    readCheckpoints,
    readBootstrap,
    readLearning,
    readSkills,
    readAdmission,
    readStats,
    readProjects,
  }
}
