import { inspectGraphifyStatus, type GraphifyStatus } from '../integrations/graphify.js'
import type { ContinuityStore } from '../storage/continuity-store.js'
import type { GrantStore } from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { MetricsStore, RetrievalStatsSummary } from '../storage/metrics-store.js'
import type { PrivateMemoryStore } from '../storage/private-memory.js'
import type { SkillStore } from '../storage/skill-store.js'
import { getPlatformMatrix, type PlatformMatrix } from './platform.js'

export type DashboardStats = {
  counts: {
    memories: number
    activeGrants: number
    openCheckpoints: number
    episodes: number
    activeProcedures: number
    activeSkills: number
    companions: number
  }
  retrieval: RetrievalStatsSummary
  graphify: GraphifyStatus
  platform: PlatformMatrix
  reportText: string
}

const EMPTY_RETRIEVAL: RetrievalStatsSummary = {
  sampleCount: 0,
  injectedCount: 0,
  skippedEmptyCount: 0,
  skippedSlowCount: 0,
  p50LatencyMs: 0,
  p95LatencyMs: 0,
  maxLatencyMs: 0,
  totalEstimatedTokens: 0,
  avgEstimatedTokens: 0,
  handoffInjections: 0,
  suggestionInjections: 0,
  graphifyInjections: 0,
  unknownOutcomes: 0,
  dailyTrends: [],
}

/**
 * Build a sanitized diagnostic summary containing only aggregate counts,
 * latency percentiles, token estimates, Graphify availability, and platform support.
 * Never includes memory bodies, prompts, secrets, or filesystem paths.
 */
export function buildSanitizedDoctorReport(
  stats: Omit<DashboardStats, 'reportText'> & { outdatedArtifactsCount?: number },
): string {
  const r = stats.retrieval
  const lines = [
    `Platform: ${stats.platform.currentTarget} (${stats.platform.supportLevel}, ${stats.platform.sqliteDriver})`,
    `Memories: ${stats.counts.memories} | Grants: ${stats.counts.activeGrants} | Open handoffs: ${stats.counts.openCheckpoints}`,
    `Learning: ${stats.counts.episodes} episodes | ${stats.counts.activeProcedures} active procedures | ${stats.counts.activeSkills} active skills | ${stats.counts.companions} companions`,
    `Retrieval (30d): ${r.sampleCount} samples (${r.injectedCount} injected, ${r.skippedSlowCount} skipped-slow, ${r.unknownOutcomes} unknown outcomes)`,
    `Latency: p50=${r.p50LatencyMs}ms p95=${r.p95LatencyMs}ms max=${r.maxLatencyMs}ms | Avg injected=${r.avgEstimatedTokens} tok`,
    `Graphify: ${stats.graphify.available ? `ready (${stats.graphify.nodeCount} nodes, ${stats.graphify.edgeCount} edges)` : stats.graphify.reason}`,
  ]
  if (stats.outdatedArtifactsCount && stats.outdatedArtifactsCount > 0) {
    lines.push(`Outdated artifacts: ${stats.outdatedArtifactsCount}`)
  }
  return lines.join('\n')
}

export function buildDashboardStats(deps: {
  scope: string
  worktree?: string
  privateStore: Pick<PrivateMemoryStore, 'list'>
  grants: Pick<GrantStore, 'listActive'>
  continuity?: Pick<ContinuityStore, 'listCheckpoints'>
  learning?: Pick<LearningStore, 'countEpisodes' | 'listProcedures'>
  skills?: Pick<SkillStore, 'listSkills' | 'listCompanions'>
  metrics?: Pick<MetricsStore, 'summarizeRetrieval'>
  nowMs?: number
}): DashboardStats {
  const nowMs = deps.nowMs ?? Date.now()
  const memories = deps.privateStore.list(deps.scope, { limit: 1, offset: 0 }).total
  const activeGrants = deps.grants.listActive(deps.scope, nowMs).length
  const openCheckpoints = deps.continuity && deps.worktree
    ? deps.continuity.listCheckpoints(deps.scope, deps.worktree, { includeCompleted: false, limit: 50 }).length
    : 0
  const episodes = deps.learning ? deps.learning.countEpisodes(deps.scope) : 0
  const activeProcedures = deps.learning
    ? deps.learning.listProcedures(deps.scope, { statuses: ['active'], limit: 50 }).length
    : 0
  const activeSkills = deps.skills
    ? deps.skills.listSkills(deps.scope, { includeDisabled: false, limit: 50 }).filter((s) => s.status === 'active').length
    : 0
  const companions = deps.skills
    ? deps.skills.listCompanions(deps.scope, { limit: 50 }).length
    : 0

  const retrieval = deps.metrics ? deps.metrics.summarizeRetrieval(deps.scope, nowMs) : EMPTY_RETRIEVAL
  const graphify = inspectGraphifyStatus(deps.worktree)
  const platform = getPlatformMatrix()
  const base = {
    counts: {
      memories,
      activeGrants,
      openCheckpoints,
      episodes,
      activeProcedures,
      activeSkills,
      companions,
    },
    retrieval,
    graphify,
    platform,
  }
  return {
    ...base,
    reportText: buildSanitizedDoctorReport(base),
  }
}
