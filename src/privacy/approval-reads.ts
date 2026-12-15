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
import type { PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import type { ProjectScopeSummary } from '../storage/project-relink.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import type {
  SkillCompanionRecord,
  SkillRecord,
  SkillSettings,
  SkillStore,
} from '../storage/skill-store.js'
import type { ScopeKind } from './memory-actions.js'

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

export function createApprovalReaders(deps: {
  privateStore: Pick<PrivateMemoryStore, 'list' | 'search'>
  grants: Pick<GrantStore, 'listActive'>
  backup?: BackupStore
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
    readCheckpoints,
    readBootstrap,
    readLearning,
    readSkills,
    readStats,
    readProjects,
  }
}
