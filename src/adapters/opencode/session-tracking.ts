import { realpathSync } from 'node:fs'
import { buildDeterministicSessionCard } from '../../continuity/session-cards.js'
import { buildAutomatedCheckpointDraft, summarizeObjectiveCategories, type SanitizedCheckpointDraft } from '../../continuity/checkpoint.js'
import { classifyCommandSignal } from '../../learning/episodes.js'
import { sessionDigest } from '../../retrieval/admission-trace.js'
import type { createContextRetriever } from '../../retrieval/context.js'
import type { createTurnRetriever } from '../../retrieval/turn-cache.js'
import type { ContinuityStore } from '../../storage/continuity-store.js'
import type { attachLifecycleHooks } from './lifecycle.js'

type SessionTrackEntry = {
  goal?: string
  tools: string[]
  signals: string[]
  failedSignals: string[]
  modelId?: string
}

export function createSessionTracker(
  deps: Parameters<typeof attachLifecycleHooks>[0],
  turns: ReturnType<typeof createTurnRetriever>,
  retriever: ReturnType<typeof createContextRetriever>,
) {
  const { ctx, scope, privateStore, traceBuffer } = deps
  const fingerprintSessions = new Set<string>()
  const activeExecutions = new Set<string>()
  const sessionTrack = new Map<string, SessionTrackEntry>()
  const stagedCompactions = new Map<string, SanitizedCheckpointDraft>()
  const pendingCards = new Map<string, Set<{ owned: boolean; cancelled: boolean }>>()

  // Invalidate outstanding hooks on purge, including lookups that have not resolved yet.
  const ac = new AbortController()
  const deleted = new Set<string>()
  const sessions = new Map<string, { purged: boolean }>()
  function generation(id: string) {
    return traceBuffer?.sessionGeneration(scope.id, sessionDigest(scope.id, id))
  }
  function sessionToken(id: string) {
    let token = sessions.get(id)
    if (!token) {
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!)
      token = { purged: deleted.has(id) || ac.signal.aborted }
      sessions.set(id, token)
    }
    return token
  }

  function discard(id: string) {
    sessions.delete(id)
    turns.deleteSession(id)
    activeExecutions.delete(id)
    stagedCompactions.delete(id)
    sessionTrack.delete(id)
    fingerprintSessions.delete(id)
    retriever.discardSession?.(scope.id, id)
  }

  function trackSession(sessionID: string, update: { goal?: string; tool?: string; modelId?: string }) {
    let entry = sessionTrack.get(sessionID)
    if (!entry) {
      if (sessionTrack.size >= 64) {
        const oldest = sessionTrack.keys().next().value
        if (oldest) sessionTrack.delete(oldest)
      }
      entry = { tools: [], signals: [], failedSignals: [] }
      sessionTrack.set(sessionID, entry)
    }
    if (update.goal) entry.goal = summarizeObjectiveCategories(update.goal)
    if (update.modelId) entry.modelId = update.modelId
    if (update.tool && !entry.tools.includes(update.tool) && entry.tools.length < 8) {
      entry.tools.push(update.tool)
    }
  }

  function trackSignal(id: string, command: string, succeeded: boolean) {
    const signal = classifyCommandSignal(command)
    if (!signal) return
    trackSession(id, {})
    const entry = sessionTrack.get(id)!
    const target = succeeded ? entry.signals : entry.failedSignals
    const tag = `${signal.category}:${signal.toolTag}`
    if (!target.includes(tag) && target.length < 8) target.push(tag)
  }

  function activeFactKeys(): string[] {
    return privateStore.list(scope.id, { limit: 50, offset: 0 }).items
      .filter(item => (item.status ?? 'active') === 'active').map(item => item.fact)
  }

  async function ownsSession(sessionID: string, forPurge = false): Promise<boolean> {
    let dir: string | undefined
    try {
      const info = await ctx.session.get({ sessionID })
      dir = info?.location?.directory
      if (info && !dir) return false
    } catch {
      // A deleted session may already be unavailable from the host.
      if (!forPurge) return false
    }
    if (dir) return realpathSync(dir) === scope.directory
    return forPurge && (sessionTrack.has(sessionID) || stagedCompactions.has(sessionID) ||
      [...(pendingCards.get(sessionID) ?? [])].some(capture => capture.owned) ||
      retriever.hasPendingSession(scope.id, sessionID) ||
      Boolean(deps.sessionPurge?.hasArtifacts(scope.id, scope.directory, sessionID)))
  }

  function buildIdleCard(id: string) {
    const tracked = sessionTrack.get(id)
    const items = privateStore.list(scope.id, { limit: 50, offset: 0 }).items.filter(item => (item.status ?? 'active') === 'active')
    const refs = items.map(item => item.fact).filter(fact => /^[a-z0-9:_-]{1,96}$/i.test(fact)).slice(0, 12)
    return buildDeterministicSessionCard({
      status: 'completed', toolSignals: tracked?.signals ?? [], failedSignals: tracked?.failedSignals ?? [],
      memoryRefs: refs,
      decisionSummaries: items.filter(item => refs.includes(item.fact) && item.kind === 'decision' && item.epistemicClass === 'user_asserted').map(item => item.body),
      modelId: tracked?.modelId,
    })
  }

  function saveInterrupted(continuity: ContinuityStore, id: string) {
    const tracked = sessionTrack.get(id)
    const existing = continuity.getCheckpointBySession(scope.id, scope.directory, id)
    const draft = buildAutomatedCheckpointDraft({
      status: 'interrupted',
      goal: tracked?.goal ?? existing?.goal,
      completedWork: tracked?.tools.map((t) => `Used tool: ${t}`),
      blockers: ['Interrupted: execution stopped'],
      memoryRefs: activeFactKeys(),
      modelId: tracked?.modelId ?? existing?.modelId,
    })
    privateStore.runImmediate(() =>
      continuity.upsertCheckpoint({
        scope: scope.id,
        worktree: scope.directory,
        sessionId: id,
        ...draft,
      }),
    )
  }

  function saveCompacted(
    continuity: ContinuityStore,
    id: string,
    staged: SanitizedCheckpointDraft | undefined,
    model?: { providerID: string; id: string } | null,
  ) {
    const tracked = sessionTrack.get(id)
    const existing = continuity.getCheckpointBySession(scope.id, scope.directory, id)
    const draft = buildAutomatedCheckpointDraft({
      status: 'compacted',
      goal: staged?.goal ?? tracked?.goal ?? existing?.goal,
      completedWork: staged?.completedWork ?? tracked?.tools.map((t) => `Used tool: ${t}`),
      memoryRefs: staged?.memoryRefs ?? existing?.memoryRefs ?? activeFactKeys(),
      modelId: model
        ? `${model.providerID}/${model.id}`
        : (staged?.modelId ?? tracked?.modelId ?? existing?.modelId),
    })
    privateStore.runImmediate(() =>
      continuity.upsertCheckpoint({
        scope: scope.id,
        worktree: scope.directory,
        sessionId: id,
        ...draft,
      }),
    )
  }

  function clear() {
    activeExecutions.clear()
    stagedCompactions.clear()
    pendingCards.clear()
    sessionTrack.clear()
    fingerprintSessions.clear()
    sessions.clear()
    deleted.clear()
  }

  return {
    ac, activeExecutions, deleted, fingerprintSessions, pendingCards, sessions, stagedCompactions,
    activeFactKeys, buildIdleCard, clear, discard, generation, ownsSession, saveCompacted, saveInterrupted,
    sessionToken, trackSession, trackSignal,
  }
}
