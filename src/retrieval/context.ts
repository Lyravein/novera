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
import { auxiliaryId, beginAdmission, SURFACES, type AdmissionTraceBuffer, type AdmissionDecision, type AdmissionSurface, type SurfacePolicy, type TraceInput } from './admission-trace.js'
import { checkpointSource, memorySource, sourceSignature, type ReferenceSource, type SourceStores } from './reference-sources.js'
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

type ChatInput = TraceInput & {
  queryText: string
  contextLines?: readonly string[]
  onRendered?: (sources: ReferenceSource[], mode: 'normal' | 'resume') => void
  modelLimits?: { context?: number; output?: number }
  surfacePolicy?: SurfacePolicy
  holdout?: boolean
  userDisabled?: boolean
  attempt?: ReturnType<typeof beginAdmission>
}

export function createContextRetriever(deps: SourceStores & {
  traceBuffer?: AdmissionTraceBuffer
  surfacePolicy?: SurfacePolicy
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
  const notices = deps.learning && createProactiveNoticeBuffer(deps.learning, deps.traceBuffer)

  function flushBuffers(runImmediate: SqliteDb['runImmediate']): { notices: number } {
    if (!metrics?.pendingCount() && !notices?.pendingCount() && !deps.traceBuffer?.pendingCount()) return { notices: 0 }
    const samples = metrics?.snapshot()
    const suggestions = notices?.snapshot()
    const traces = deps.traceBuffer?.snapshot()
    const count = runImmediate(() => {
      // The outer transaction commits all batches together.
      samples?.write((fn) => fn())
      traces?.write()
      return suggestions?.write() ?? 0
    })
    samples?.acknowledge()
    suggestions?.acknowledge()
    traces?.acknowledge()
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

  function retrieveForChat(input: ChatInput): string | undefined {
    const attempt = input.attempt ?? beginAdmission(deps.traceBuffer, input, deps)
    try {
      return select(input, attempt)
    } catch (error) {
      attempt.finish('error', null)
      throw error
    }
  }

  function select(input: ChatInput, attempt: ReturnType<typeof beginAdmission>): string | undefined {
    const startMs = performance.now()
    const { projectScope: scope, worktree, sessionId, nowMs } = input
    const terms = buildSearchTerms(input.queryText)
    attempt.queryTermCount = terms.length
    const policy = input.surfacePolicy ?? deps.surfacePolicy
    const enabled = (surface: AdmissionSurface) => policy?.[surface] ??
      (policy === undefined || surface === 'memory' || surface === 'checkpoint')
    const budgetFor = (mode: 'normal' | 'resume') => computeContextBudget({
      contextLimit: input.modelLimits?.context, outputLimit: input.modelLimits?.output, mode,
    })
    attempt.budgetTokens = budgetFor('normal').maxTokens
    if (input.holdout) return attempt.finish('abstained', 'holdout')
    if (input.userDisabled || !SURFACES.some(enabled)) return attempt.finish('abstained', 'user_disabled')
    const blocked = () => !input.isApprovedLocal && deps.learning?.getSettings(scope).localOnlyDisclosure === true
    if (blocked()) {
      return attempt.finish('abstained', 'disabled_by_policy')
    }
    const disclose = (owner = scope, dataClass: DataClass = 'project-fact') => deps.grants.canDisclose({
      scope: owner, purpose: 'chat', destination: input.destination, dataClass, isApprovedLocal: input.isApprovedLocal, nowMs,
    })
    const seen = new Set(input.contextLines?.map(line => line.trim().toLowerCase()))
    const duplicate = (body: string) => seen.has(body.trim().toLowerCase())
    const projectAllowed = disclose()
    const memory = enabled('memory') && !!terms.length
    const continuity = enabled('checkpoint') && projectAllowed && worktree ? deps.continuity : undefined
    const learning = enabled('proactive') && projectAllowed && terms.length && sessionId ? deps.learning : undefined
    const skills = enabled('companion') && projectAllowed && terms.length && (deps.companionsReady?.() ?? true) ? deps.skills : undefined
    const revisions = () => JSON.stringify([
      deps.grants.policyRevision(scope), memory && deps.grants.policyRevision(GLOBAL_SCOPE),
      enabled('memory') && (memory || continuity) && deps.privateStore.scopeRevision(scope), memory && deps.privateStore.scopeRevision(GLOBAL_SCOPE),
      continuity?.continuityRevision(scope, worktree!), learning?.learningRevision(scope), skills?.skillRevision(scope),
    ])
    const initial = revisions()
    const auxiliaryItem = (surface: AdmissionSurface, id: string, decision: AdmissionDecision) => attempt.item({
      surface, sourceScope: scope, opaqueId: auxiliaryId(scope, surface, id), decision, score: null, rankPos: null,
    })
    let selectedCheckpoint: CheckpointRecord | undefined
    let open: CheckpointRecord[] = []
    if (continuity && worktree) {
      const resumed = continuity.getResumedCheckpoint(scope, worktree)
      const owned = (cp: CheckpointRecord) => cp.scope === scope && cp.worktree === worktree && cp.status !== 'completed'
      if (resumed && owned(resumed)) selectedCheckpoint = resumed
      else if (sessionId && terms.length) {
        open = continuity.listCheckpoints(scope, worktree, { includeCompleted: false, limit: 10 })
          .filter(cp => owned(cp) && cp.sessionId !== sessionId)
          .filter(cp => {
            if (terms.includes('resume') || terms.includes('checkpoint')) return true
            const words = new Set(buildSearchTerms([cp.goal, cp.currentState, ...cp.openTasks, ...cp.nextSteps].join(' ')))
            if (terms.some(term => words.has(term))) return true
            auxiliaryItem('checkpoint', cp.id, 'filtered_coverage')
            return false
          })
        if (open.length === 1) selectedCheckpoint = open[0]
      }
    }
    if (selectedCheckpoint && duplicate(selectedCheckpoint.goal)) {
      auxiliaryItem('checkpoint', selectedCheckpoint.id, 'filtered_duplicate')
      selectedCheckpoint = undefined
    }
    if (!terms.length && !selectedCheckpoint) return attempt.finish('abstained', 'no_intent')
    const budget = budgetFor(selectedCheckpoint ? 'resume' : 'normal')
    attempt.budgetTokens = budget.maxTokens
    const search = (scopeKind: CandidateInput['scopeKind'], scope: string, limit: number): CandidateInput[] => {
      if (!memory) return []
      if (deps.privateStore.searchTermsWithScores) {
        return deps.privateStore.searchTermsWithScores(scope, terms, { limit })
          .map(row => ({ ...row, scopeKind, scope }))
      }
      return deps.privateStore.searchTerms(scope, terms, { limit })
        .map((item, rankIndex) => ({ item, rankIndex, scopeKind, scope }))
    }
    const candidates = [...search('project', scope, budget.maxItems), ...search('global', GLOBAL_SCOPE, Math.min(4, budget.maxItems))]
    const memoryItem = (candidate: CandidateInput, decision: AdmissionDecision, score: number | null = null, rankPos: number | null = null) =>
      attempt.item({ surface: 'memory', sourceScope: candidate.scope, opaqueId: candidate.item.opaqueId, score, rankPos, decision })
    const permitted = (c: CandidateInput) => {
      if (c.scope !== c.item.scope) return false
      if (disclose(c.scope, dataClassFor(c.scopeKind, c.item))) return true
      memoryItem(c, 'filtered_grant')
      return false
    }
    if (selectedCheckpoint) seen.add(selectedCheckpoint.goal.trim().toLowerCase())
    const distinct = candidates.filter(permitted).filter(candidate => {
      if (!duplicate(candidate.item.body)) return true
      memoryItem(candidate, 'filtered_duplicate')
      return false
    })
    const { selected, rejected } = evaluateMemoryCandidates(distinct, terms, nowMs)
    for (const { candidate, reason, score } of rejected) memoryItem(candidate, reason, score)
    selected.forEach((c, idx) => memoryItem(c, 'filtered_budget', c.score, idx + 1))

    const auxiliary: Array<{ lines: string[]; sources: ReferenceSource[] }> = []
    const project = { scope, dataClass: 'project-fact' as const }
    const handoffLines: string[] = []
    for (const candidate of selected) seen.add(candidate.item.body.trim().toLowerCase())
    function append(lines: string[], sources: ReferenceSource[]) {
      for (const source of sources) {
        if (source.surface !== 'memory') auxiliaryItem(source.surface, source.surface === 'graphify' ? 'summary' : source.id, 'filtered_budget')
      }
      auxiliary.push({ lines, sources })
      handoffLines.push(...lines)
    }
    function remaining(limit: number, fraction: number) {
      const used = handoffLines.reduce((total, line) => total + line.length + 1, 0)
      return Math.max(0, Math.min(limit, budget.maxChars - REFERENCE_OVERHEAD_CHARS - used - 1,
        Math.floor(budget.maxChars * fraction) - used))
    }
    if (selectedCheckpoint) {
      const activeFacts = new Set<string>()
      if (enabled('memory') && selectedCheckpoint.memoryRefs.length) {
        for (const item of deps.privateStore.list(scope, { limit: 50, offset: 0 }).items) {
          if (item.scope === scope && disclose(scope, dataClassFor('project', item))) activeFacts.add(item.fact)
        }
      }
      const lines = formatCheckpointLines(selectedCheckpoint, { activeFactKeys: activeFacts, maxChars: budget.checkpointMaxChars, nowMs })
      append(lines, [checkpointSource(selectedCheckpoint, activeFacts)])
    } else if (open.length > 1) {
      append([`- [handoff/available] Multiple open handoffs (${open.length}) exist for this worktree; run /novera resume to choose.`],
        open.map(cp => checkpointSource(cp)))
    }
    let pendingProactive: ProactiveCandidate | undefined
    if (learning && sessionId) {
      const sources: ReferenceSource[] = []
      pendingProactive = pickProactiveCandidate({
        learning, hasSeenNotice: notices?.hasSeen, scope, taskKey: sessionId, queryTerms: terms, maxChars: remaining(360, 0.4),
        duplicate, onFiltered: (id, reason) => auxiliaryItem('proactive', id, reason),
        onSelected(proc) {
          seen.add(proc.guidance.trim().toLowerCase())
          sources.push({ ...project, surface: 'proactive', id: proc.id, signature: sourceSignature(proc) })
        },
      })
      if (pendingProactive) append([pendingProactive.line], sources)
    }
    if (skills) {
      const sources: ReferenceSource[] = []
      const lines = selectCompanionLines({
        store: skills, scope, queryTerms: terms, maxChars: remaining(280, 0.35), duplicate,
        onFiltered: (id, reason) => auxiliaryItem('companion', id, reason),
        onSelected(comp) {
          seen.add(comp.guidance.trim().toLowerCase())
          sources.push({ ...project, surface: 'companion', id: comp.id, targetSkillId: comp.targetSkillId, signature: sourceSignature(comp) })
        },
      })
      append(lines, sources)
    }
    if (enabled('graphify') && projectAllowed && worktree && terms.length) {
      const sources: ReferenceSource[] = []
      const lines = queryGraphifySummary(worktree, terms, remaining(280, 0.3), signature => {
        sources.push({ ...project, surface: 'graphify', signature })
      }, duplicate, reason => auxiliaryItem('graphify', 'summary', reason))
      append(lines, sources)
    }
    if (revisions() !== initial || blocked()) {
      for (const row of attempt.items.values()) if (row.decision === 'filtered_budget') row.decision = 'filtered_revision'
      return attempt.finish('abstained', 'gate_blocked')
    }
    const rechecked = selected.filter(permitted)
    if (handoffLines.length && !disclose()) {
      for (const row of attempt.items.values()) if (row.surface !== 'memory') row.decision = 'filtered_grant'
      handoffLines.length = 0
    }
    const { block, rendered, renderedLines } = renderReferenceBlock(
      rechecked.map(({ scopeKind, item }) => ({ scopeKind, ...item })),
      { maxChars: budget.maxChars, maxItems: budget.maxItems, handoffLines },
    )
    const elapsedMs = attempt.elapsed()
    if (maxLatencyMs > 0 && elapsedMs > maxLatencyMs) {
      recordSample(scope, startMs, { injected: false, skippedSlow: true, estimatedTokens: 0, itemCount: 0,
        hasHandoff: false, hasSuggestion: false, hasGraphify: false }, nowMs)
      return attempt.finish('skipped_slow', null)
    }
    const sources = rendered.map(item => memorySource(item, dataClassFor(item.scopeKind, item)))
    for (const group of auxiliary) {
      if (group.lines.some(line => renderedLines.has(line))) sources.push(...group.sources)
    }
    if (block) input.onRendered?.(sources, budget.mode)
    const hasSuggestion = sources.some(source => source.surface === 'proactive')
    if (pendingProactive && hasSuggestion && sessionId) {
      notices?.markSeen(scope, sessionId, pendingProactive.noticeKey, nowMs, attempt.stamp?.owner)
    }
    recordSample(scope, startMs, {
      injected: Boolean(block), skippedSlow: false, estimatedTokens: block ? Math.ceil(block.length / 4) : 0,
      itemCount: rendered.length, hasSuggestion, hasHandoff: sources.some(s => s.surface === 'checkpoint'),
      hasGraphify: sources.some(s => s.surface === 'graphify'),
    }, nowMs)
    if (block) attempt.finish('injected', null, sources, block)
    else {
      const decisions = new Set([...attempt.items.values()].map(row => row.decision))
      const reason = decisions.has('filtered_budget') ? 'budget_too_small' : decisions.has('filtered_grant') ? 'gate_blocked' :
        decisions.has('filtered_duplicate') ? 'duplicate_of_context' : decisions.size ? 'below_threshold' : 'no_candidates'
      attempt.finish('abstained', reason)
    }
    return block
  }

  function discardSession(scope: string, sessionId: string) {
    notices?.discardSession(scope, sessionId)
    deps.traceBuffer?.discardSession(scope, sessionId)
  }
  return { retrieveForChat, flushBuffers, discardSession }
}
