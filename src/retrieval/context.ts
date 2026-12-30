import type { ClaimsStore } from '../storage/claims-store.js'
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
import { checkpointSource, finalizeSourceAuthority, memorySource, sourcePermitted, sourceSignature, sourcesAuthorityStamp, sourcesGeneration, type MemoryReferenceSource, type PermissionCheck, type ReferenceSource, type SourceStores } from './reference-sources.js'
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
  claims?: Pick<ClaimsStore, 'hasConflictedMatches'>
  traceBuffer?: AdmissionTraceBuffer
  surfacePolicy?: SurfacePolicy
  privateStore: Pick<PrivateMemoryStore, 'scopeRevision' | 'searchTerms' | 'list'> & Partial<Pick<PrivateMemoryStore, 'searchTermsWithScores'>>
  grants: Pick<GrantStore, 'policyRevision' | 'canDisclose'>
  continuity?: Pick<ContinuityStore, 'continuityRevision' | 'getResumedCheckpoint' | 'listCheckpoints'> & Partial<Pick<ContinuityStore, 'searchSessionCards'>>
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
    const disclose = (owner = scope, dataClass: DataClass = 'project-fact', at = nowMs) => sourcePermitted(deps, {
      worktree: worktree ?? '', destination: input.destination, isApprovedLocal: input.isApprovedLocal, nowMs,
    }, owner, dataClass, at)
    const seen = new Set(input.contextLines?.map(line => line.trim().toLowerCase()))
    const duplicate = (body: string) => seen.has(body.trim().toLowerCase())
    const projectAllowed = disclose()
    const memory = enabled('memory') && !!terms.length
    const continuity = enabled('checkpoint') && projectAllowed && worktree ? deps.continuity : undefined
    const learning = enabled('proactive') && projectAllowed && terms.length && sessionId ? deps.learning : undefined
    const skills = enabled('companion') && projectAllowed && terms.length && (deps.companionsReady?.() ?? true) ? deps.skills : undefined
    const graphifyEnabled = enabled('graphify') && projectAllowed && Boolean(worktree) && terms.length > 0
    const snapshot = () => sourcesGeneration(deps, scope, {
      worktree,
      sessionId,
      memory: Boolean(enabled('memory') && (memory || continuity)),
      globalMemory: Boolean(memory),
      continuity: Boolean(continuity && worktree),
      learning: Boolean(learning),
      skills: Boolean(skills),
      graphify: graphifyEnabled,
    })
    const initial = snapshot()
    const auxiliaryItem = (surface: AdmissionSurface, id: string, decision: AdmissionDecision) => attempt.item({
      surface, sourceScope: scope, opaqueId: auxiliaryId(scope, surface, id), decision, score: null, rankPos: null,
    })
    let selectedCheckpoint: CheckpointRecord | undefined
    let open: CheckpointRecord[] = []
    let checkpointGroup: { lines: string[]; sources: ReferenceSource[] } | undefined
    let checkpointRefs: MemoryReferenceSource[] = []
    let checkpointMaxChars = 0
    const decisionBodies = new Map<string, string>()
    const renderCheckpoint = (cp: CheckpointRecord, refs: readonly MemoryReferenceSource[], maxChars: number) => {
      const allowedBodies = new Set(refs.map(ref => decisionBodies.get(ref.fact)).filter(Boolean))
      const safe = cp.cardKind === 'session_card' ? { ...cp, decisions: cp.decisions.filter(body => allowedBodies.has(body)) } : cp
      return formatCheckpointLines(safe, { activeFactKeys: new Set(refs.map(ref => ref.fact)), maxChars, nowMs })
    }
    if (continuity && worktree) {
      const resumed = continuity.getResumedCheckpoint(scope, worktree)
      const owned = (cp: CheckpointRecord) => cp.scope === scope && cp.worktree === worktree && cp.status !== 'completed' && cp.cardKind !== 'session_card'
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
        if (!selectedCheckpoint && !open.length) {
          selectedCheckpoint = continuity.searchSessionCards?.(scope, worktree, terms, { excludeSessionId: sessionId, limit: 1, nowMs })
            .map(row => row.card).find(cp => cp.scope === scope && cp.worktree === worktree && cp.sessionId !== sessionId &&
              cp.cardKind === 'session_card' && cp.expiresAt !== null && cp.expiresAt > (nowMs ?? Date.now()))
        }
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
      const active = (item: CandidateInput['item']) => (item.status ?? 'active') === 'active'
      // Eligibility is applied before LIMIT in the store so inactive matches
      // cannot crowd out an active match; keep the filter for custom stores.
      if (deps.privateStore.searchTermsWithScores) {
        return deps.privateStore.searchTermsWithScores(scope, terms, { limit })
          .filter(row => active(row.item))
          .map(row => ({ ...row, scopeKind, scope }))
      }
      return deps.privateStore.searchTerms(scope, terms, { limit })
        .filter(active)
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
      const group = { lines, sources }
      auxiliary.push(group)
      handoffLines.push(...lines)
      return group
    }
    function remaining(limit: number, fraction: number) {
      const used = handoffLines.reduce((total, line) => total + line.length + 1, 0)
      return Math.max(0, Math.min(limit, budget.maxChars - REFERENCE_OVERHEAD_CHARS - used - 1,
        Math.floor(budget.maxChars * fraction) - used))
    }
    if (selectedCheckpoint) {
      const activeRefs: MemoryReferenceSource[] = []
      if (enabled('memory') && selectedCheckpoint.memoryRefs.length) {
        for (const fact of new Set(selectedCheckpoint.memoryRefs)) {
          const item = deps.privateStore.getByFact(scope, fact)
          if (item && item.scope === scope && item.status === 'active' &&
              disclose(scope, dataClassFor('project', item))) {
            if (item.kind === 'decision' && item.epistemicClass === 'user_asserted') decisionBodies.set(fact, item.body)
            activeRefs.push(memorySource(item, dataClassFor('project', item)))
          }
        }
      }
      checkpointRefs = activeRefs
      checkpointMaxChars = budget.checkpointMaxChars
      const lines = renderCheckpoint(selectedCheckpoint, activeRefs, budget.checkpointMaxChars)
      checkpointGroup = append(lines, [checkpointSource(selectedCheckpoint, activeRefs)])
    } else if (open.length > 1) {
      append([`- [handoff/available] Multiple open handoffs (${open.length}) exist for this worktree; run /novera resume to choose.`],
        open.map(cp => checkpointSource(cp)))
    }
    let pendingProactive: ProactiveCandidate | undefined
    const noticeGeneration = learning && sessionId
      ? (attempt.noticeStamp ?? notices?.generation(scope, sessionId))
      : undefined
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
    if (graphifyEnabled && worktree) {
      const sources: ReferenceSource[] = []
      const lines = queryGraphifySummary(worktree, terms, remaining(280, 0.3), signature => {
        sources.push({ ...project, surface: 'graphify', signature })
      }, duplicate, reason => auxiliaryItem('graphify', 'summary', reason))
      append(lines, sources)
    }
    const gateBlocked = () => {
      for (const row of attempt.items.values()) if (row.decision === 'filtered_budget') row.decision = 'filtered_revision'
      return attempt.finish('abstained', 'gate_blocked')
    }
    const memoryMatches = (source: MemoryReferenceSource) => {
      if (typeof deps.privateStore.getByFact !== 'function') return true
      const current = deps.privateStore.getByFact(source.scope, source.fact)
      return !!current && (current.status ?? 'active') === 'active' && current.revision === source.revision &&
        memorySource(current, source.dataClass).signature === source.signature
    }
    const validateSources = () => {
      const authorityStamp = sourcesAuthorityStamp(deps)
      if (snapshot() !== initial || blocked()) return undefined
      const validationBefore = snapshot()
      const selectedCurrent = selected.map(candidate =>
        memoryMatches(memorySource(candidate.item, dataClassFor(candidate.scopeKind, candidate.item))))
      const refsCurrent = checkpointRefs.map(memoryMatches)
      const cpCurrent = selectedCheckpoint && deps.continuity?.getCheckpoint(scope, worktree!, selectedCheckpoint.id)
      const checkpointCurrent = !selectedCheckpoint || !!cpCurrent && sourceSignature(cpCurrent) === sourceSignature(selectedCheckpoint) &&
        (cpCurrent.cardKind !== 'session_card' || cpCurrent.expiresAt !== null && cpCurrent.expiresAt > (nowMs ?? Date.now()))
      const validationAfter = snapshot()
      if (!checkpointCurrent || selectedCurrent.some(current => !current) || refsCurrent.some(current => !current) ||
        validationAfter !== validationBefore || validationAfter !== initial || blocked()) {
        return undefined
      }
      const finalNow = nowMs ?? Date.now()
      const projectAllowedFinal = disclose(scope, 'project-fact', finalNow)
      const selectedChecks: PermissionCheck[] = selected.map((candidate, index) => {
        const dataClass = dataClassFor(candidate.scopeKind, candidate.item)
        return {
          scope: candidate.scope,
          dataClass,
          allowed: selectedCurrent[index] && candidate.scope === candidate.item.scope &&
            disclose(candidate.scope, dataClass, finalNow),
        }
      })
      const refChecks: PermissionCheck[] = checkpointRefs.map((ref, index) => ({
        scope: ref.scope,
        dataClass: ref.dataClass,
        allowed: refsCurrent[index] && disclose(ref.scope, ref.dataClass, finalNow),
      }))
      const checks: PermissionCheck[] = [...selectedChecks, ...refChecks]
      if (handoffLines.length) checks.push({ scope, dataClass: 'project-fact', allowed: projectAllowedFinal })
      const authority = finalizeSourceAuthority(deps, {
        worktree: worktree ?? '', destination: input.destination, isApprovedLocal: input.isApprovedLocal, nowMs,
      }, { stamp: authorityStamp, blocked, checks, nowMs: finalNow })
      return { authority, projectAllowedFinal }
    }
    let validated = validateSources()
    if (validated?.authority.stampChanged && !blocked() && snapshot() === initial) {
      validated = validateSources()
    }
    if (!validated || validated.authority.mutated) return gateBlocked()
    const { authority, projectAllowedFinal } = validated
    if (selectedCheckpoint?.cardKind === 'session_card' &&
        (selectedCheckpoint.expiresAt === null || selectedCheckpoint.expiresAt <= authority.freshNow)) return gateBlocked()
    const rechecked = selected.filter((_, index) => authority.allowed[index])
    const currentRefs = checkpointRefs.filter((_, index) =>
      authority.allowed[selected.length + index])
    const projectAllowedFinalAfter = handoffLines.length
      ? authority.allowed[selected.length + checkpointRefs.length]
      : projectAllowedFinal
    for (const candidate of selected) {
      if (rechecked.includes(candidate)) continue
      const row = attempt.items.get('memory' + candidate.item.opaqueId)
      if (row?.decision === 'filtered_budget') row.decision = 'filtered_grant'
    }
    if (checkpointGroup && selectedCheckpoint && currentRefs.length !== checkpointRefs.length) {
      checkpointGroup.lines = renderCheckpoint(selectedCheckpoint, currentRefs, checkpointMaxChars)
      checkpointGroup.sources = [checkpointSource(selectedCheckpoint, currentRefs)]
      handoffLines.length = 0
      for (const group of auxiliary) handoffLines.push(...group.lines)
    }
    if (handoffLines.length && !projectAllowedFinalAfter) {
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
    const sources: ReferenceSource[] = rendered.map(item => memorySource(item, dataClassFor(item.scopeKind, item)))
    for (const group of auxiliary) {
      if (group.lines.some(line => renderedLines.has(line))) sources.push(...group.sources)
    }
    if (block) input.onRendered?.(sources, budget.mode)
    const hasSuggestion = sources.some(source => source.surface === 'proactive')
    if (pendingProactive && hasSuggestion && sessionId) {
      notices?.markSeen(scope, sessionId, pendingProactive.noticeKey, nowMs, noticeGeneration)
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
        decisions.has('filtered_duplicate') ? 'duplicate_of_context' : decisions.size ? 'below_threshold' :
        projectAllowed && deps.claims?.hasConflictedMatches(scope, terms) ? 'conflicted_only' : 'no_candidates'
      attempt.finish('abstained', reason)
    }
    return block
  }

  function discardSession(scope: string, sessionId: string) {
    notices?.discardSession(scope, sessionId)
    deps.traceBuffer?.discardSession(scope, sessionId)
  }
  function hasPendingSession(scope: string, sessionId: string) {
    return Boolean(notices?.hasSession(scope, sessionId) || deps.traceBuffer?.hasPendingSession(scope, sessionId))
  }
  return { retrieveForChat, flushBuffers, discardSession, hasPendingSession }
}
