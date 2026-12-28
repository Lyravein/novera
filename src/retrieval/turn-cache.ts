import { randomUUID } from 'node:crypto'
import { beginAdmission, sessionDigest, type AdmissionTraceBuffer, type TraceInput } from './admission-trace.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import { computeContextBudget, type ContextBudgetMode } from './budget.js'
import type { createContextRetriever } from './context.js'
import { sourcesCurrent, type ReferenceSource, type SourceStores } from './reference-sources.js'

export type TurnTrigger = 'first_turn' | 'new_user_turn' | 'post_compaction' | 'scope_shift' | 'budget_shift' | 'hard_invalidation'

type Key = {
  sessionId: string
  userMessageId?: string
  scopeKey: string
  revisionVector: string
  budgetKey: string
}

type Decision = { mode: 'recompute'; trigger: TurnTrigger } | { mode: 'reuse'; cachedBlock: string | undefined }
type Frozen<T> = Key & { block: string | undefined; metadata?: T }
type Session<T> = { promptId?: string; frozen?: Frozen<T>; compacted?: boolean; invalidated?: boolean }

/** One LRU per location. A prompt without a context request consumes a slot too. */
export function createTurnReferenceCache<T = never>(maxSessions = 64) {
  const sessions = new Map<string, Session<T>>()
  function touch(id: string) {
    const entry: Session<T> = sessions.get(id) ?? {}
    sessions.delete(id)
    sessions.set(id, entry)
    if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!)
    return entry
  }

  function decide(input: Key & { trailingRole?: string }): Decision {
    const entry = touch(input.sessionId)
    const cached = entry.frozen
    if (!cached) return { mode: 'recompute', trigger: 'first_turn' }
    if (entry.invalidated || cached.revisionVector !== input.revisionVector) return { mode: 'recompute', trigger: 'hard_invalidation' }
    if (entry.compacted) return { mode: 'recompute', trigger: 'post_compaction' }
    if (cached.scopeKey !== input.scopeKey) return { mode: 'recompute', trigger: 'scope_shift' }
    if (cached.budgetKey !== input.budgetKey) return { mode: 'recompute', trigger: 'budget_shift' }
    const userId = input.userMessageId ?? entry.promptId
    if ((userId && cached.userMessageId !== userId) || (!userId && input.trailingRole === 'user')) {
      return { mode: 'recompute', trigger: 'new_user_turn' }
    }
    return { mode: 'reuse', cachedBlock: cached.block }
  }

  function store(input: Frozen<T>) {
    const entry = touch(input.sessionId)
    entry.frozen = { ...input, userMessageId: input.userMessageId ?? entry.promptId }
    entry.promptId = undefined
    entry.invalidated = entry.compacted = false
  }

  function invalidateScope(scopeKey: string) {
    for (const entry of sessions.values()) {
      if (entry.frozen?.scopeKey !== scopeKey) continue
      entry.invalidated = true
      entry.frozen.block = undefined
      entry.frozen.metadata = undefined
    }
  }

  return {
    decide, store, invalidateScope,
    metadata(sessionId: string) { return sessions.get(sessionId)?.frozen?.metadata },
    markPromptMessage(sessionId: string, messageId: string) { touch(sessionId).promptId = messageId },
    markCompacted(sessionId: string) { touch(sessionId).compacted = true },
    deleteSession(sessionId: string) { sessions.delete(sessionId) },
    clear() { sessions.clear() },
  }
}

type Retrieve = ReturnType<typeof createContextRetriever>['retrieveForChat']
export type TurnAdmission = { trigger: TurnTrigger | 'reused'; sources: readonly ReferenceSource[] }

export function createTurnRetriever(stores: SourceStores & { traceBuffer?: AdmissionTraceBuffer }, retrieve: Retrieve, onAdmission?: (event: TurnAdmission) => void) {
  const cache = createTurnReferenceCache<{
    mode: ContextBudgetMode; sources: ReferenceSource[]; turnId: string; queryTermCount: number; userMessageId?: string
  }>(64)
  function retrieveForTurn(input: Parameters<Retrieve>[0] & {
    worktree: string; sessionId: string; userMessageId?: string; trailingRole?: string
  }) {
    const { projectScope, worktree, sessionId, userMessageId, modelLimits } = input
    const prior = cache.metadata(sessionId)
    const sameTurn = prior && (userMessageId ? prior.userMessageId === userMessageId : input.trailingRole !== 'user')
    const request: TraceInput = { ...input, turnId: sameTurn ? prior.turnId : randomUUID() }
    const attempt = beginAdmission(stores.traceBuffer, request, stores)
    const readPolicy = () => JSON.stringify([input.destination, input.isApprovedLocal,
      stores.learning?.getSettings(projectScope).localOnlyDisclosure === true,
      stores.grants.policyRevision(projectScope), stores.grants.policyRevision(GLOBAL_SCOPE),
      stores.traceBuffer?.sessionGeneration(projectScope, sessionDigest(projectScope, sessionId)),
      stores.traceBuffer?.sessionGeneration(GLOBAL_SCOPE), input.surfacePolicy, input.holdout, input.userDisabled])
    const budget = (mode: ContextBudgetMode) => computeContextBudget({
      mode, contextLimit: modelLimits?.context, outputLimit: modelLimits?.output,
    })
    try {
      const key = { sessionId, userMessageId, scopeKey: JSON.stringify([projectScope, worktree]), revisionVector: readPolicy() }
      const decision = cache.decide({ ...key, budgetKey: JSON.stringify(budget(prior?.mode ?? 'normal')), trailingRole: input.trailingRole })
      if (decision.mode === 'reuse' && prior) {
        request.triggerKind = 'reused'
        attempt.queryTermCount = prior.queryTermCount
        attempt.budgetTokens = budget(prior.mode).maxTokens
        const current = sourcesCurrent(stores, input, prior.sources)
        // A second window may revoke permission during the selected source reads.
        const policy = readPolicy()
        if (current && policy === key.revisionVector) {
          if (attempt.elapsed() > 200) return attempt.finish('skipped_slow', null)
          attempt.finish('reused', null, prior.sources, decision.cachedBlock)
          onAdmission?.({ trigger: 'reused', sources: prior.sources })
          return decision.cachedBlock
        }
        key.revisionVector = policy
      }
      const trigger = decision.mode === 'reuse' ? 'hard_invalidation' : decision.trigger
      request.triggerKind = trigger
      if (trigger === 'new_user_turn' && sameTurn) request.turnId = randomUUID()
      let sources: ReferenceSource[] = []
      let mode: ContextBudgetMode = 'normal'
      const block = retrieve({ ...input, attempt, onRendered: (rendered, budgetMode) => { sources = rendered; mode = budgetMode } })
      cache.store({ ...key, budgetKey: JSON.stringify(budget(mode)), block,
        metadata: { mode, sources, turnId: request.turnId!, queryTermCount: attempt.queryTermCount, userMessageId } })
      onAdmission?.({ trigger, sources })
      return block
    } catch (error) {
      attempt.finish('error', null)
      throw error
    }
  }
  return { ...cache, retrieveForTurn }
}
