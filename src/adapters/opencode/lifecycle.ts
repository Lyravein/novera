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
import { observeCommandOutcome } from '../../learning/episodes.js'
import { createContextRetriever } from '../../retrieval/context.js'
import { extractUserObjectiveText, NOVERA_REF_OPEN } from '../../retrieval/query.js'
import { logDiagnostic } from '../../diagnostics/logger.js'
import type { ContinuityStore } from '../../storage/continuity-store.js'
import type { GrantStore } from '../../storage/grants.js'
import type { LearningStore } from '../../storage/learning-store.js'
import type { scopedMemory } from '../../storage/memory.js'
import type { MetricsStore } from '../../storage/metrics-store.js'
import type { PrivateMemoryStore } from '../../storage/private-memory.js'
import type { ResolvedProjectScope } from '../../storage/scope.js'
import type { SkillStore } from '../../storage/skill-store.js'

type ServerContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type SessionTrackEntry = {
  goal?: string
  tools: string[]
  modelId?: string
}

export async function attachLifecycleHooks(deps: {
  ctx: ServerContext
  scope: ResolvedProjectScope
  memory: ReturnType<typeof scopedMemory>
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
  companionsReady?: () => boolean
  onIdle?: (reason: 'execution-idle' | 'recovery') => void
  onDiagnostic?: (component: 'lifecycle', code: string, error?: unknown) => void
}): Promise<{
  flushPendingRetrievalBuffers(): void
  dispose(): Promise<void>
  activeExecutionCount(): number
  eventStreamState(): 'active' | 'dead' | 'unavailable'
}> {
  const { ctx, scope, memory, privateStore, grants, continuity, learning, skills, metrics, companionsReady, onIdle, onDiagnostic } = deps
  const emitDiag = (code: string, error?: unknown) => {
    if (onDiagnostic) onDiagnostic('lifecycle', code, error)
    else logDiagnostic('lifecycle', code, error)
  }
  if (!ctx.session?.hook || !ctx.session?.get || !ctx.tool?.hook || !ctx.provider?.get) {
    return { flushPendingRetrievalBuffers() {}, async dispose() {}, activeExecutionCount: () => 0, eventStreamState: () => 'unavailable' }
  }

  const retriever = createContextRetriever({ privateStore, grants, continuity, learning, skills, metrics, companionsReady })
  const scopedMem = memory(scope.id)
  const activeExecutions = new Set<string>()
  const sessionTrack = new Map<string, SessionTrackEntry>()
  const stagedCompactions = new Map<string, SanitizedCheckpointDraft>()
  const modelLimitsCache = new Map<string, { context?: number; output?: number }>()

  // Invalidate outstanding hooks on purge, including lookups that have not resolved yet.
  const sessions = new Map<string, { purged: boolean }>()
  function sessionToken(id: string) {
    let token = sessions.get(id)
    if (!token) {
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!)
      token = { purged: false }
      sessions.set(id, token)
    }
    return token
  }

  function trackSession(sessionID: string, update: { goal?: string; tool?: string; modelId?: string }) {
    let entry = sessionTrack.get(sessionID)
    if (!entry) {
      if (sessionTrack.size >= 64) {
        const oldest = sessionTrack.keys().next().value
        if (oldest) sessionTrack.delete(oldest)
      }
      entry = { tools: [] }
      sessionTrack.set(sessionID, entry)
    }
    if (update.goal) entry.goal = summarizeObjectiveCategories(update.goal)
    if (update.modelId) entry.modelId = update.modelId
    if (update.tool && !entry.tools.includes(update.tool) && entry.tools.length < 8) {
      entry.tools.push(update.tool)
    }
  }

  function activeFactKeys(): string[] {
    return privateStore.list(scope.id, { limit: 50, offset: 0 }).items.map((item) => item.fact)
  }

  async function resolveModelLimits(
    providerID: string,
    modelID: string,
    forceRefresh = false,
  ): Promise<{ context?: number; output?: number } | undefined> {
    const key = `${providerID}/${modelID}`
    if (!forceRefresh && modelLimitsCache.has(key)) {
      return modelLimitsCache.get(key)
    }
    if (!ctx.model?.list) return undefined
    try {
      const res = await ctx.model.list()
      const list = Array.isArray(res)
        ? res
        : res && typeof res === 'object' && 'data' in res && Array.isArray((res as { data?: unknown }).data)
          ? (res as { data: unknown[] }).data
          : []
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as {
          id?: unknown
          modelID?: unknown
          providerID?: unknown
          limit?: { context?: unknown; output?: unknown }
        }
        if (m.providerID === providerID && (m.id === modelID || m.modelID === modelID)) {
          const limits = {
            context: typeof m.limit?.context === 'number' ? m.limit.context : undefined,
            output: typeof m.limit?.output === 'number' ? m.limit.output : undefined,
          }
          modelLimitsCache.set(key, limits)
          return limits
        }
      }
    } catch {
      // Fall back to default budget when model metadata is unavailable.
    }
    return modelLimitsCache.get(key)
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
    const facts = extractVerifiedProjectFacts(command)
    const factNames = Object.keys(facts)
    if (factNames.length === 0) return
    if (!(await ownsSession(sessionID))) return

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
    })
    commit?.()
  }

  const ac = new AbortController()
  const contextReg = await ctx.session.hook('context', async (event) => {
    try {
      if (ac.signal.aborted) return
      const token = sessionToken(event.sessionID)
      if (!(await ownsSession(event.sessionID)) || sessions.get(event.sessionID) !== token) return
      token.purged = false
      for (let i = event.system.length - 1; i >= 0; i--) {
        const part = event.system[i]
        if (part.type === 'text' && part.text.startsWith(NOVERA_REF_OPEN)) {
          event.system.splice(i, 1)
        }
      }
      const queryText = extractUserObjectiveText(event.messages)
      const destination = `${event.model.providerID}/${event.model.id}`
      trackSession(event.sessionID, { goal: queryText || undefined, modelId: destination })
      const isApprovedLocal = await isLocalProvider(event.model.providerID)
      const modelLimits = await resolveModelLimits(event.model.providerID, event.model.id)
      if (sessions.get(event.sessionID) !== token) return
      const block = retriever.retrieveForChat({
        projectScope: scope.id,
        worktree: scope.directory,
        sessionId: event.sessionID,
        queryText,
        destination,
        isApprovedLocal,
        modelLimits,
      })
      if (block) {
        event.system.push({ type: 'text', text: block })
      }
    } catch (error) {
      // Keep chat responsive on lookup or retrieval failure.
      emitDiag('context_hook_failed', error)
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
          try {
          if (ev.type === 'session.deleted' || ev.type === 'session.revert.committed') {
            const id = ev.data.sessionID
            if (!deps.sessionPurge || !(await ownsSession(id, true))) continue
            sessions.delete(id)
            sessionToken(id).purged = true
            activeExecutions.delete(id)
            stagedCompactions.delete(id)
            sessionTrack.delete(id)
            retriever.discardSession?.(scope.id, id)
            deps.sessionPurge.purge(scope.id, id)
          } else if (ev.type === 'session.shell.ended') {
            if (sessions.get(ev.data.sessionID)?.purged) continue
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
              if (learning && (await ownsSession(ev.data.sessionID))) {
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
            sessionToken(ev.data.sessionID).purged = false
            activeExecutions.add(ev.data.sessionID)
          } else if (ev.type === 'session.execution.succeeded' || ev.type === 'session.execution.failed') {
            activeExecutions.delete(ev.data.sessionID)
            if (activeExecutions.size === 0) onIdle?.('execution-idle')
          } else if (ev.type === 'session.execution.interrupted') {
            activeExecutions.delete(ev.data.sessionID)
            if (continuity && !sessions.get(ev.data.sessionID)?.purged && (await ownsSession(ev.data.sessionID))) {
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
            const staged = stagedCompactions.get(ev.data.sessionID)
            stagedCompactions.delete(ev.data.sessionID)
            if (continuity && !sessions.get(ev.data.sessionID)?.purged && (await ownsSession(ev.data.sessionID))) {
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
            if (!dir || realpathSync(dir) !== scope.directory) {
              activeExecutions.delete(ev.data.sessionID)
              stagedCompactions.delete(ev.data.sessionID)
              sessionTrack.delete(ev.data.sessionID)
              sessions.delete(ev.data.sessionID)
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
    flushPendingRetrievalBuffers() { retriever.flushBuffers(privateStore.runImmediate) },
    activeExecutionCount: () => activeExecutions.size,
    eventStreamState: () => streamState,
    async dispose() {
      ac.abort()
      activeExecutions.clear()
      stagedCompactions.clear()
      sessionTrack.clear()
      sessions.clear()
      try {
        await contextReg.dispose()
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
