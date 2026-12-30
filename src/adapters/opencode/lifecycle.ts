import { buildDeterministicSessionCard } from '../../continuity/session-cards.js'
import { computeRepoFingerprint, type RepoFingerprintResult } from '../../claims/fingerprint.js'
import type { ClaimsStore } from '../../storage/claims-store.js'
import { realpathSync } from 'node:fs'
import type { Plugin } from '@opencode/plugin'
import {
  buildAutomatedCheckpointDraft,
  extractCompactionDraft,
  summarizeObjectiveCategories,
  type SanitizedCheckpointDraft,
} from '../../continuity/checkpoint.js'
import { isLoopbackUrl } from '../../control/client.js'
import {
  deterministicUuid,
  extractCommandFromToolInput,
  extractVerifiedProjectFacts,
  isSuccessfulToolResult,
} from '../../learning/capture.js'
import { classifyCommandSignal, observeCommandOutcome } from '../../learning/episodes.js'
import { sessionDigest, type AdmissionTraceBuffer } from '../../retrieval/admission-trace.js'
import { createContextRetriever } from '../../retrieval/context.js'
import { createTurnRetriever, type TurnAdmission } from '../../retrieval/turn-cache.js'
import { GLOBAL_SCOPE } from '../../storage/scope.js'
import { latestUserObjective, NOVERA_REF_OPEN } from '../../retrieval/query.js'
import { logDiagnostic } from '../../diagnostics/logger.js'
import type { ContinuityStore } from '../../storage/continuity-store.js'
import type { GrantStore } from '../../storage/grants.js'
import type { LearningStore } from '../../storage/learning-store.js'
import type { scopedMemory } from '../../storage/memory.js'
import type { MetricsStore } from '../../storage/metrics-store.js'
import type { PrivateMemoryStore } from '../../storage/private-memory.js'
import type { ResolvedProjectScope } from '../../storage/scope.js'
import type { SkillStore } from '../../storage/skill-store.js'
import { createModelLimitsResolver } from './model-limits.js'

type ServerContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type SessionTrackEntry = {
  goal?: string
  tools: string[]
  signals: string[]
  failedSignals: string[]
  modelId?: string
}

export async function attachLifecycleHooks(deps: {
  ctx: ServerContext
  scope: ResolvedProjectScope
  memory: ReturnType<typeof scopedMemory>
  claims?: ClaimsStore
  privateStore: PrivateMemoryStore
  grants: GrantStore
  sessionPurge?: {
    hasArtifacts(scope: string, worktree: string, sessionId: string): boolean
    purge(scope: string, sessionId: string): void
  }
  continuity?: ContinuityStore
  learning?: LearningStore
  skills?: SkillStore
  metrics?: MetricsStore
  traceBuffer?: AdmissionTraceBuffer
  companionsReady?: () => boolean
  onIdle?: (reason: 'execution-idle' | 'recovery') => void
  onAdmission?: (event: TurnAdmission) => void
  onDiagnostic?: (component: 'lifecycle', code: string, error?: unknown) => void
}): Promise<{
  invalidateScope(scopeId: string): void
  flushPendingRetrievalBuffers(): void
  dispose(): Promise<void>
  activeExecutionCount(): number
  eventStreamState(): 'active' | 'dead' | 'unavailable'
}> {
  const { ctx, scope, memory, privateStore, continuity, learning, traceBuffer, onIdle, onDiagnostic } = deps
  const emitDiag = (code: string, error?: unknown) => {
    if (onDiagnostic) onDiagnostic('lifecycle', code, error)
    else logDiagnostic('lifecycle', code, error)
  }
  if (!ctx.session?.hook || !ctx.session?.get || !ctx.tool?.hook || !ctx.provider?.get) {
    return { invalidateScope() {}, flushPendingRetrievalBuffers() {}, async dispose() {}, activeExecutionCount: () => 0, eventStreamState: () => 'unavailable' }
  }

  function refreshFingerprints(): RepoFingerprintResult | undefined {
    if (!deps.claims) return undefined
    let result: RepoFingerprintResult | undefined
    try { result = computeRepoFingerprint(scope.directory) } catch { /* Unavailable manifests suppress unverified claims. */ }
    deps.claims.verifyScopeFingerprints(scope.id, result)
    return result
  }
  refreshFingerprints()
  const fingerprintSessions = new Set<string>()

  const retriever = createContextRetriever(deps)
  const turns = createTurnRetriever(deps, retriever.retrieveForChat, deps.onAdmission)
  const scopedMem = memory(scope.id)
  if (learning) scopedMem.setPauseGuard?.(() => learning.getSettings(scope.id).paused === true)
  const activeExecutions = new Set<string>()
  const sessionTrack = new Map<string, SessionTrackEntry>()
  const stagedCompactions = new Map<string, SanitizedCheckpointDraft>()
  const pendingCards = new Map<string, Set<{ owned: boolean; cancelled: boolean }>>()
  const resolveModelLimits = createModelLimitsResolver(ctx)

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

  async function isLocalProvider(providerID: string): Promise<boolean> {
    try {
      const res = await ctx.provider.get({ providerID })
      const info = res && typeof res === 'object' && 'data' in res
        ? (res as { data?: { settings?: { baseURL?: unknown } } }).data
        : (res as { settings?: { baseURL?: unknown } } | undefined)
      const baseURL = info?.settings?.baseURL
      return typeof baseURL === 'string' && isLoopbackUrl(baseURL)
    } catch {
      return false
    }
  }

  async function admitVerifiedFacts(
    command: string,
    sourceKind: 'tool' | 'shell',
    sourceKey: string,
    taskKey: string,
    sessionID: string,
  ): Promise<void> {
    const isPaused = () => learning?.getSettings(scope.id).paused === true
    if (isPaused()) return
    const facts = extractVerifiedProjectFacts(command)
    const factNames = Object.keys(facts)
    if (factNames.length === 0) return
    const token = sessionToken(sessionID)
    if (token.purged || !(await ownsSession(sessionID)) || sessions.get(sessionID) !== token) return

    const repo = refreshFingerprints()
    const source = deterministicUuid(sourceKind, sourceKey)
    const task = deterministicUuid('task', taskKey)
    const revision = privateStore.nextFactRevision(scope.id, factNames)
    const commit = scopedMem.prepare({
      origin: 'verified-project',
      owner: scope.id,
      source,
      task,
      revision,
      facts,
      ...(repo ? { fingerprint: repo.fingerprint } : {}),
    }, isPaused)
    if (isPaused()) {
      scopedMem.cancel?.(source)
      return
    }
    commit?.(isPaused)
    if (deps.claims && !repo) deps.claims.verifyScopeFingerprints(scope.id, undefined)
  }

  const promptReg = await ctx.session.hook('prompt', async (event) => {
    const id = event.sessionID
    if (ac.signal.aborted || deleted.has(id)) return
    const token = sessionToken(id)
    try {
      if (!(await ownsSession(id)) || sessions.get(id) !== token) return
      token.purged = false
      if (!fingerprintSessions.has(id)) {
        refreshFingerprints()
        if (fingerprintSessions.size >= 128) fingerprintSessions.delete(fingerprintSessions.values().next().value!)
        fingerprintSessions.add(id)
      }
      turns.markPromptMessage(id, String(event.messageID))
    } catch (error) {
      emitDiag('prompt_hook_failed', error)
    }
  })
  const contextReg = await ctx.session.hook('context', async (event) => {
    try {
      for (let i = event.system.length - 1; i >= 0; i--) {
        const part = event.system[i]
        if (part.type === 'text' && part.text.startsWith(NOVERA_REF_OPEN)) {
          event.system.splice(i, 1)
        }
      }
      const id = event.sessionID
      if (ac.signal.aborted || deleted.has(id)) return
      const token = sessionToken(id)
      const before = generation(id)
      if (token.purged) return
      if (!(await ownsSession(id))) { traceBuffer?.scopeUnknown(); return }
      if (sessions.get(id) !== token || generation(id) !== before) return
      const { text: queryText, id: userMessageId } = latestUserObjective(event.messages)
      const destination = [event.model.providerID, event.model.id].join('/')
      const isApprovedLocal = await isLocalProvider(event.model.providerID)
      if (sessions.get(id) !== token || generation(id) !== before) return
      const modelLimits = await resolveModelLimits(event.model.providerID, event.model.id)
      if (sessions.get(id) !== token || generation(id) !== before) return
      if (!(await ownsSession(id))) { traceBuffer?.scopeUnknown(); return }
      if (sessions.get(id) !== token || generation(id) !== before) return
      trackSession(id, { goal: queryText || undefined, modelId: destination })
      const block = turns.retrieveForTurn({
        trailingRole: event.messages.at(-1)?.role,
        contextLines: event.system.flatMap(part => part.type === 'text' ? part.text.split(/\r?\n/) : []),
        userMessageId,
        projectScope: scope.id,
        worktree: scope.directory,
        sessionId: event.sessionID,
        queryText,
        destination,
        isApprovedLocal,
        modelLimits,
      })
      if (block && generation(id) === before) {
        event.system.push({ type: 'text', text: block })
      }
    } catch (error) {
      // Keep chat responsive on lookup or retrieval failure.
      emitDiag('context_hook_failed')
    }
  })

  // Stage progress without setting event.result so native compaction summary stays intact.
  const compactionReg = await ctx.session.hook('compaction', async (event) => {
    try {
      const token = sessionToken(event.sessionID)
      if (!continuity || token.purged || !(await ownsSession(event.sessionID)) || sessions.get(event.sessionID) !== token) return
      const draft = extractCompactionDraft(
        event.messages,
        activeFactKeys(),
        `${event.model.providerID}/${event.model.id}`,
      )
      stagedCompactions.set(event.sessionID, draft)
    } catch (error) {
      // Never block native compaction.
      emitDiag('compaction_hook_failed', error)
    }
  })

  const toolReg = await ctx.tool.hook('execute.after', async (event) => {
    try {
      const token = sessionToken(event.sessionID)
      if (token.purged || !(await ownsSession(event.sessionID)) || sessions.get(event.sessionID) !== token) return
      if (event.status === 'completed') {
        trackSession(event.sessionID, { tool: event.tool })
      }
      const command = extractCommandFromToolInput(event.tool, event.input)
      if (!command) return
      const succeeded = isSuccessfulToolResult(event.status, event.status === 'completed' ? event.result : undefined)
      if (succeeded) {
        await admitVerifiedFacts(
          command,
          'tool',
          `${event.sessionID}:${event.id}`,
          `${event.sessionID}:${event.messageID}`,
          event.sessionID,
        )
      }
      if (sessions.get(event.sessionID) !== token || token.purged) return
      trackSignal(event.sessionID, command, succeeded)
      if (learning && sessions.get(event.sessionID) === token) {
        const res = privateStore.runImmediate(() =>
          observeCommandOutcome({
            learning,
            scope: scope.id,
            worktree: scope.directory,
            taskKey: event.sessionID,
            source: deterministicUuid('tool', `${event.sessionID}:${event.id}`),
            command,
            succeeded,
          }),
        )
        if (res.enqueuedReflection) onIdle?.('recovery')
      }
    } catch (error) {
      // Never fail tool execution on observation errors.
      emitDiag('tool_hook_failed', error)
    }
  })

  const idleReg = await ctx.session.hook('experimental.idle', async event => {
    const id = event.sessionID
    if (!continuity || ac.signal.aborted || deleted.has(id) || !Array.isArray(event.background) || event.background.length) return
    const token = sessionToken(id)
    const before = generation(id)
    const capture = { owned: false, cancelled: false }
    const pending = pendingCards.get(id) ?? new Set<typeof capture>()
    pending.add(capture)
    pendingCards.set(id, pending)
    try {
      if (token.purged || !(await ownsSession(id)) || sessions.get(id) !== token || capture.cancelled) return
      capture.owned = true
      const info = await ctx.session.get({ sessionID: id })
      if (!info || info.parentID || !info.location?.directory || realpathSync(info.location.directory) !== scope.directory ||
          token.purged || capture.cancelled || sessions.get(id) !== token || generation(id) !== before) return
      const tracked = sessionTrack.get(id)
      const items = privateStore.list(scope.id, { limit: 50, offset: 0 }).items.filter(item => (item.status ?? 'active') === 'active')
      const refs = items.map(item => item.fact).filter(fact => /^[a-z0-9:_-]{1,96}$/i.test(fact)).slice(0, 12)
      const draft = buildDeterministicSessionCard({
        status: 'completed', toolSignals: tracked?.signals ?? [], failedSignals: tracked?.failedSignals ?? [],
        memoryRefs: refs,
        decisionSummaries: items.filter(item => refs.includes(item.fact) && item.kind === 'decision' && item.epistemicClass === 'user_asserted').map(item => item.body),
        modelId: tracked?.modelId,
      })
      privateStore.runImmediate(() => {
        if (token.purged || capture.cancelled || sessions.get(id) !== token || generation(id) !== before || ac.signal.aborted) return
        continuity.upsertCheckpoint({ scope: scope.id, worktree: scope.directory, sessionId: id, ...draft })
      })
    } catch (error) {
      if (!capture.cancelled) emitDiag('session_card_capture_failed', error)
    } finally {
      pending.delete(capture)
      if (!pending.size && pendingCards.get(id) === pending) pendingCards.delete(id)
    }
  })

  let streamState: 'active' | 'dead' | 'unavailable' =
    typeof ctx.event?.subscribe === 'function' ? 'active' : 'unavailable'
  if (ctx.event?.subscribe) {
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: [
            'session.shell.ended',
            'session.execution.started',
            'session.execution.succeeded',
            'session.execution.failed',
            'session.execution.interrupted',
            'session.compaction.ended',
            'session.compaction.failed',
            'session.model.selected',
            'session.moved',
            'session.deleted',
            'session.revert.committed',
          ],
          signal: ac.signal,
        })) {
          if (ac.signal.aborted) break
          try {
          if (ev.type === 'session.deleted' || ev.type === 'session.revert.committed') {
            const id = ev.data.sessionID
            // Cancel pending reads even if the host has already forgotten the session.
            for (const capture of pendingCards.get(id) ?? []) capture.cancelled = true
            if (!(await ownsSession(id, true)) || ac.signal.aborted) continue
            if (ev.type === 'session.deleted') continuity?.deleteBySession(scope.id, id)
            else continuity?.revertSession(scope.id, id, ev.data.to)
            deps.sessionPurge?.purge(scope.id, id)
            if (ev.type === 'session.deleted') deleted.add(id)
            discard(id)
            sessionToken(id).purged = true
          } else if (ev.type === 'session.shell.ended') {
            const token = sessionToken(ev.data.sessionID)
            if (token.purged) continue
            if (
              ev.data.shell.status === 'exited' &&
              typeof ev.data.shell.command === 'string'
            ) {
              const succeeded = ev.data.shell.exit === 0
              if (succeeded) {
                await admitVerifiedFacts(
                  ev.data.shell.command,
                  'shell',
                  `${ev.data.sessionID}:${ev.data.shell.id}`,
                  ev.data.sessionID,
                  ev.data.sessionID,
                )
              }
              if (sessions.get(ev.data.sessionID) === token && !token.purged && (await ownsSession(ev.data.sessionID)) && sessions.get(ev.data.sessionID) === token) {
                trackSignal(ev.data.sessionID, ev.data.shell.command, succeeded)
              }
              if (learning && (await ownsSession(ev.data.sessionID)) && sessions.get(ev.data.sessionID) === token) {
                const res = privateStore.runImmediate(() =>
                  observeCommandOutcome({
                    learning,
                    scope: scope.id,
                    worktree: scope.directory,
                    taskKey: ev.data.sessionID,
                    source: deterministicUuid('shell', `${ev.data.sessionID}:${ev.data.shell.id}`),
                    command: ev.data.shell.command,
                    succeeded,
                  }),
                )
                if (res.enqueuedReflection) onIdle?.('recovery')
              }
            }
          } else if (ev.type === 'session.execution.started') {
            if (deleted.has(ev.data.sessionID)) continue
            sessionToken(ev.data.sessionID).purged = false
            activeExecutions.add(ev.data.sessionID)
          } else if (ev.type === 'session.execution.succeeded' || ev.type === 'session.execution.failed') {
            activeExecutions.delete(ev.data.sessionID)
            if (activeExecutions.size === 0) onIdle?.('execution-idle')
          } else if (ev.type === 'session.execution.interrupted') {
            activeExecutions.delete(ev.data.sessionID)
            const token = sessionToken(ev.data.sessionID)
            if (continuity && !token.purged && (await ownsSession(ev.data.sessionID)) && sessions.get(ev.data.sessionID) === token) {
              const tracked = sessionTrack.get(ev.data.sessionID)
              const existing = continuity.getCheckpointBySession(scope.id, scope.directory, ev.data.sessionID)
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
                  sessionId: ev.data.sessionID,
                  ...draft,
                }),
              )
            }
          } else if (ev.type === 'session.compaction.ended') {
            const id = ev.data.sessionID
            const token = sessionToken(id)
            const staged = stagedCompactions.get(id)
            stagedCompactions.delete(id)
            if (token.purged || !(await ownsSession(id)) || sessions.get(id) !== token) continue
            turns.markCompacted(id)
            if (continuity) {
              const tracked = sessionTrack.get(ev.data.sessionID)
              const existing = continuity.getCheckpointBySession(scope.id, scope.directory, ev.data.sessionID)
              const draft = buildAutomatedCheckpointDraft({
                status: 'compacted',
                goal: staged?.goal ?? tracked?.goal ?? existing?.goal,
                completedWork: staged?.completedWork ?? tracked?.tools.map((t) => `Used tool: ${t}`),
                memoryRefs: staged?.memoryRefs ?? existing?.memoryRefs ?? activeFactKeys(),
                modelId: ev.data.model
                  ? `${ev.data.model.providerID}/${ev.data.model.id}`
                  : (staged?.modelId ?? tracked?.modelId ?? existing?.modelId),
              })
              privateStore.runImmediate(() =>
                continuity.upsertCheckpoint({
                  scope: scope.id,
                  worktree: scope.directory,
                  sessionId: ev.data.sessionID,
                  ...draft,
                }),
              )
            }
          } else if (ev.type === 'session.compaction.failed') {
            // Preserve any prior confirmed checkpoint unchanged.
            stagedCompactions.delete(ev.data.sessionID)
          } else if (ev.type === 'session.model.selected') {
            await resolveModelLimits(ev.data.model.providerID, ev.data.model.id, true)
          } else if (ev.type === 'session.moved') {
            const dir = ev.data.location?.directory
            let owned = false
            try {
              owned = !!dir && realpathSync(dir) === scope.directory
            } finally {
              if (!owned) discard(ev.data.sessionID)
            }
          }
          } catch (error) {
            // Log sanitized per-event error and continue stream.
            emitDiag('event_handler_failed', error)
          }
        }
        if (!ac.signal.aborted) {
          streamState = 'dead'
          emitDiag('event_stream_dead')
        }
      } catch (error) {
        if (!ac.signal.aborted) {
          streamState = 'dead'
          emitDiag('event_stream_dead', error)
        }
      }
    })()
  }

  return {
    invalidateScope(scopeId) {
      if (scopeId === scope.id || scopeId === GLOBAL_SCOPE) turns.invalidateScope(JSON.stringify([scope.id, scope.directory]))
    },
    flushPendingRetrievalBuffers() { retriever.flushBuffers(privateStore.runImmediate) },
    activeExecutionCount: () => activeExecutions.size,
    eventStreamState: () => streamState,
    async dispose() {
      ac.abort()
      activeExecutions.clear()
      stagedCompactions.clear()
      pendingCards.clear()
      sessionTrack.clear()
      fingerprintSessions.clear()
      sessions.clear()
      deleted.clear()
      turns.clear()
      try {
        await Promise.all([promptReg.dispose(), contextReg.dispose(), idleReg.dispose()])
      } finally {
        try {
          await compactionReg.dispose()
        } finally {
          await toolReg.dispose()
        }
      }
    },
  }
}
