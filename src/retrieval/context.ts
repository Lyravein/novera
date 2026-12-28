import { formatCheckpointLines } from '../continuity/checkpoint.js'
import { queryGraphifySummary } from '../integrations/graphify.js'
import { selectCompanionLines } from '../skills/companions.js'
import type { CheckpointRecord, ContinuityStore } from '../storage/continuity-store.js'
import type { SqliteDb } from '../storage/db.js'
import type { DataClass, GrantStore } from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import { createMetricsBuffer, type MetricsBuffer, type MetricsStore } from '../storage/metrics-store.js'
import type { PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import type { SkillStore } from '../storage/skill-store.js'
import { checkpointSource, memorySource, sourceSignature, type ReferenceSource } from './reference-sources.js'
import { computeContextBudget } from './budget.js'
import { createProactiveNoticeBuffer, pickProactiveCandidate, type ProactiveCandidate } from './proactive.js'
import { buildSearchTerms, renderReferenceBlock, REFERENCE_OVERHEAD_CHARS } from './query.js'
import { evaluateMemoryCandidates, type CandidateInput } from './ranking.js'

function dataClassFor(scopeKind: 'project' | 'global', item: PrivateMemoryItem): DataClass {
  if (scopeKind === 'global') {
    return item.origin === 'verified-project' ? 'global-guidance' : 'user-preference'
  }
  return item.kind === 'preference' ? 'user-preference' : 'project-fact'
}

export function createContextRetriever(deps: {
  privateStore: Pick<PrivateMemoryStore, 'scopeRevision' | 'searchTerms' | 'list'> & Partial<Pick<PrivateMemoryStore, 'searchTermsWithScores'>>
  grants: Pick<GrantStore, 'policyRevision' | 'canDisclose'>
  continuity?: Pick<ContinuityStore, 'continuityRevision' | 'getResumedCheckpoint' | 'listCheckpoints'>
  learning?: Pick<LearningStore, 'learningRevision' | 'getSettings' | 'listProcedures' | 'hasProactiveNotice' | 'recordProactiveNotice'>
  skills?: Pick<SkillStore, 'skillRevision' | 'listCompanions'>
  companionsReady?: () => boolean
  metrics?: Pick<MetricsStore, 'recordSamplesBatch' | 'pruneMetrics'>
  metricsBuffer?: MetricsBuffer
  maxLatencyMs?: number
}) {
  const maxLatencyMs = deps.maxLatencyMs ?? 200

  const metrics = deps.metricsBuffer ?? (deps.metrics && createMetricsBuffer(deps.metrics))
  const notices = deps.learning && createProactiveNoticeBuffer(deps.learning)

  function flushBuffers(runImmediate: SqliteDb['runImmediate']): { notices: number } {
    if (!metrics?.pendingCount() && !notices?.pendingCount()) return { notices: 0 }
    const samples = metrics?.snapshot()
    const suggestions = notices?.snapshot()
    const count = runImmediate(() => {
      // The outer transaction commits both batches together.
      samples?.write((fn) => fn())
      return suggestions?.write() ?? 0
    })
    samples?.acknowledge()
    suggestions?.acknowledge()
    return { notices: count }
  }

  function recordSample(
    scope: string,
    startMs: number,
    sample: {
      injected: boolean
      skippedSlow: boolean
      estimatedTokens: number
      itemCount: number
      hasHandoff: boolean
      hasSuggestion: boolean
      hasGraphify: boolean
    },
    nowMs?: number,
  ): void {
    if (!metrics) return
    try {
      metrics.push(
        {
          scope,
          latencyMs: Math.round(performance.now() - startMs),
          ...sample,
        },
        nowMs,
      )
    } catch {
      // Telemetry failures must never disrupt chat.
    }
  }

  function retrieveForChat(input: {
    projectScope: string
    worktree?: string
    sessionId?: string
    queryText: string
    destination: string
    isApprovedLocal: boolean
    onRendered?: (sources: ReferenceSource[], mode: 'normal' | 'resume') => void
    modelLimits?: { context?: number; output?: number }
    nowMs?: number
  }): string | undefined {
    const startMs = performance.now()
    const terms = buildSearchTerms(input.queryText)
    const settings = deps.learning?.getSettings(input.projectScope)
    if (settings?.localOnlyDisclosure === true && !input.isApprovedLocal) {
      return undefined
    }

    const pRev = deps.privateStore.scopeRevision(input.projectScope)
    const gRev = deps.privateStore.scopeRevision(GLOBAL_SCOPE)
    const pPol = deps.grants.policyRevision(input.projectScope)
    const gPol = deps.grants.policyRevision(GLOBAL_SCOPE)
    const cRev = deps.continuity && input.worktree
      ? deps.continuity.continuityRevision(input.projectScope, input.worktree)
      : ''
    const lRev = deps.learning ? deps.learning.learningRevision(input.projectScope) : ''
    const sRev = deps.skills ? deps.skills.skillRevision(input.projectScope) : ''

    let selectedCheckpoint: CheckpointRecord | undefined
    let open: CheckpointRecord[] = []
    let multiHandoffCount = 0
    if (deps.continuity && input.worktree) {
      const resumed = deps.continuity.getResumedCheckpoint(input.projectScope, input.worktree)
      if (resumed) {
        selectedCheckpoint = resumed
      } else if (input.sessionId) {
        open = deps.continuity
          .listCheckpoints(input.projectScope, input.worktree, { includeCompleted: false, limit: 10 })
          .filter((cp) => cp.sessionId !== input.sessionId)
        if (open.length === 1) {
          selectedCheckpoint = open[0]
        } else if (open.length > 1) {
          multiHandoffCount = open.length
        }
      }
    }

    const canDiscloseContinuity = (selectedCheckpoint !== undefined || multiHandoffCount > 1)
      ? deps.grants.canDisclose({
          scope: input.projectScope,
          purpose: 'chat',
          destination: input.destination,
          dataClass: 'project-fact',
          isApprovedLocal: input.isApprovedLocal,
          nowMs: input.nowMs,
        })
      : false

    if (!canDiscloseContinuity) {
      selectedCheckpoint = undefined
      multiHandoffCount = 0
    }

    if (terms.length === 0 && !selectedCheckpoint && multiHandoffCount <= 1) {
      return undefined
    }

    const budget = computeContextBudget({
      contextLimit: input.modelLimits?.context,
      outputLimit: input.modelLimits?.output,
      mode: selectedCheckpoint ? 'resume' : 'normal',
    })

    const search = (scopeKind: CandidateInput['scopeKind'], scope: string, limit: number): CandidateInput[] => {
      if (terms.length === 0) return []
      if (deps.privateStore.searchTermsWithScores) {
        return deps.privateStore.searchTermsWithScores(scope, terms, { limit })
          .map((row) => ({ ...row, scopeKind, scope }))
      }
      return deps.privateStore.searchTerms(scope, terms, { limit })
        .map((item, rankIndex) => ({ item, rankIndex, scopeKind, scope }))
    }
    const candidates = [
      ...search('project', input.projectScope, budget.maxItems),
      ...search('global', GLOBAL_SCOPE, Math.min(4, budget.maxItems)),
    ]
    const permitted = ({ scopeKind, scope, item }: CandidateInput) =>
      deps.grants.canDisclose({
        scope,
        purpose: 'chat',
        destination: input.destination,
        dataClass: dataClassFor(scopeKind, item),
        isApprovedLocal: input.isApprovedLocal,
        nowMs: input.nowMs,
      })
    const { selected: allowed } = evaluateMemoryCandidates(candidates.filter(permitted), terms, input.nowMs)

    const auxiliary: Array<{ lines: string[]; sources: ReferenceSource[] }> = []
    const project = { scope: input.projectScope, dataClass: 'project-fact' as const }
    let handoffLines: string[] = []
    let hasHandoff = false
    let hasSuggestion = false
    let hasGraphify = false
    let pendingProactive: ProactiveCandidate | undefined
    if (selectedCheckpoint) {
      const activeFacts = new Set(
        deps.privateStore.list(input.projectScope, { limit: 50, offset: 0 }).items.map((item) => item.fact),
      )
      handoffLines = formatCheckpointLines(selectedCheckpoint, {
        activeFactKeys: activeFacts,
        maxChars: budget.checkpointMaxChars,
        nowMs: input.nowMs,
      })
      hasHandoff = handoffLines.length > 0
      auxiliary.push({ lines: handoffLines, sources: [checkpointSource(selectedCheckpoint, activeFacts)] })
    } else if (multiHandoffCount > 1) {
      handoffLines = [
        `- [handoff/available] Multiple open handoffs (${multiHandoffCount}) exist for this worktree; run /novera resume to choose.`,
      ]
      hasHandoff = true
      auxiliary.push({ lines: handoffLines, sources: open.map(cp => checkpointSource(cp)) })
    }

    if (
      deps.learning &&
      input.sessionId &&
      terms.length > 0 &&
      deps.grants.canDisclose({
        scope: input.projectScope,
        purpose: 'chat',
        destination: input.destination,
        dataClass: 'project-fact',
        isApprovedLocal: input.isApprovedLocal,
        nowMs: input.nowMs,
      })
    ) {
      const usedChars = handoffLines.reduce((acc, line) => acc + line.length + 1, 0)
      const remainingForBlock = Math.max(0, budget.maxChars - REFERENCE_OVERHEAD_CHARS - usedChars - 1)
      const proactiveCap = Math.min(360, remainingForBlock, Math.max(0, Math.floor(budget.maxChars * 0.4) - usedChars))
      const sources: ReferenceSource[] = []
      pendingProactive = pickProactiveCandidate({
        onSelected: proc => sources.push({ ...project, surface: 'proactive', id: proc.id, signature: sourceSignature(proc) }),
        learning: deps.learning,
        hasSeenNotice: notices?.hasSeen,
        scope: input.projectScope,
        taskKey: input.sessionId,
        queryTerms: terms,
        maxChars: proactiveCap,
      })
      if (pendingProactive) {
        auxiliary.push({ lines: [pendingProactive.line], sources })
        handoffLines = [...handoffLines, pendingProactive.line]
      }
    }

    if (
      deps.skills &&
      (deps.companionsReady?.() ?? true) &&
      terms.length > 0 &&
      deps.grants.canDisclose({
        scope: input.projectScope,
        purpose: 'chat',
        destination: input.destination,
        dataClass: 'project-fact',
        isApprovedLocal: input.isApprovedLocal,
        nowMs: input.nowMs,
      })
    ) {
      const usedChars = handoffLines.reduce((acc, line) => acc + line.length + 1, 0)
      const compCap = Math.min(280, Math.max(0, Math.floor(budget.maxChars * 0.35) - usedChars))
      const sources: ReferenceSource[] = []
      const compLines = selectCompanionLines({
        onSelected: comp => sources.push({ ...project, surface: 'companion', id: comp.targetSkillId, signature: sourceSignature(comp) }),
        store: deps.skills,
        scope: input.projectScope,
        queryTerms: terms,
        maxChars: compCap,
      })
      auxiliary.push({ lines: compLines, sources })
      handoffLines = [...handoffLines, ...compLines]
    }

    if (
      input.worktree &&
      terms.length > 0 &&
      deps.grants.canDisclose({
        scope: input.projectScope,
        purpose: 'chat',
        destination: input.destination,
        dataClass: 'project-fact',
        isApprovedLocal: input.isApprovedLocal,
        nowMs: input.nowMs,
      })
    ) {
      const usedChars = handoffLines.reduce((acc, line) => acc + line.length + 1, 0)
      const graphCap = Math.min(280, Math.max(0, Math.floor(budget.maxChars * 0.3) - usedChars))
      const sources: ReferenceSource[] = []
      const graphLines = queryGraphifySummary(input.worktree, terms, graphCap, signature => {
        sources.push({ ...project, surface: 'graphify', signature })
      })
      auxiliary.push({ lines: graphLines, sources })
      if (graphLines.length > 0) hasGraphify = true
      handoffLines = [...handoffLines, ...graphLines]
    }

    if (allowed.length === 0 && handoffLines.length === 0) {
      recordSample(input.projectScope, startMs, {
        injected: false,
        skippedSlow: false,
        estimatedTokens: 0,
        itemCount: 0,
        hasHandoff: false,
        hasSuggestion: false,
        hasGraphify: false,
      }, input.nowMs)
      return undefined
    }

    if (
      deps.privateStore.scopeRevision(input.projectScope) !== pRev ||
      deps.privateStore.scopeRevision(GLOBAL_SCOPE) !== gRev ||
      deps.grants.policyRevision(input.projectScope) !== pPol ||
      deps.grants.policyRevision(GLOBAL_SCOPE) !== gPol ||
      (deps.continuity && input.worktree
        ? deps.continuity.continuityRevision(input.projectScope, input.worktree) !== cRev
        : false) ||
      (deps.learning ? deps.learning.learningRevision(input.projectScope) !== lRev : false) ||
      (deps.skills ? deps.skills.skillRevision(input.projectScope) !== sRev : false)
    ) {
      return undefined
    }

    const rechecked = allowed.filter(permitted)
    if (rechecked.length === 0 && handoffLines.length === 0) {
      recordSample(input.projectScope, startMs, {
        injected: false,
        skippedSlow: false,
        estimatedTokens: 0,
        itemCount: 0,
        hasHandoff: false,
        hasSuggestion: false,
        hasGraphify: false,
      }, input.nowMs)
      return undefined
    }

    const { block, rendered, renderedLines } = renderReferenceBlock(
      rechecked.map(({ scopeKind, item }) => ({ scopeKind, ...item })),
      {
        maxChars: budget.maxChars,
        maxItems: budget.maxItems,
        handoffLines,
      },
    )
    const elapsedMs = Math.round(performance.now() - startMs)
    if (maxLatencyMs > 0 && elapsedMs > maxLatencyMs) {
      recordSample(input.projectScope, startMs, {
        injected: false,
        skippedSlow: true,
        estimatedTokens: 0,
        itemCount: 0,
        hasHandoff: false,
        hasSuggestion: false,
        hasGraphify: false,
      }, input.nowMs)
      return undefined
    }
    if (block && input.onRendered) {
      const sources = rendered.map(item => memorySource(item, dataClassFor(item.scopeKind, item)))
      for (const group of auxiliary) {
        if (group.lines.some(line => renderedLines.has(line))) sources.push(...group.sources)
      }
      input.onRendered(sources, budget.mode)
    }
    if (pendingProactive && block && input.sessionId && renderedLines.has(pendingProactive.line)) {
      hasSuggestion = true
      notices?.markSeen(input.projectScope, input.sessionId, pendingProactive.noticeKey, input.nowMs)
    }
    recordSample(input.projectScope, startMs, {
      injected: Boolean(block),
      skippedSlow: false,
      estimatedTokens: block ? Math.ceil(block.length / 4) : 0,
      itemCount: rendered.length,
      hasHandoff,
      hasSuggestion,
      hasGraphify,
    }, input.nowMs)
    return block
  }

  return { retrieveForChat, flushBuffers, discardSession: notices?.discardSession }
}
