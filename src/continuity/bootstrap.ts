import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import {
  deterministicUuid,
  extractCommandFromToolInput,
  extractVerifiedProjectFacts,
  isSuccessfulToolResult,
} from '../learning/capture.js'
import type { ContinuityStore, ImportCursorRecord, ImportMode } from '../storage/continuity-store.js'
import type { LeaseStore } from '../storage/lease-store.js'
import type { scopedMemory } from '../storage/memory.js'
import type { PrivateMemoryStore } from '../storage/private-memory.js'
import type { ResolvedProjectScope } from '../storage/scope.js'

export const DEFAULT_RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_LEASE_TTL_MS = 60_000

export type SessionInfoLike = {
  id: string
  fork?: { sessionID?: string }
  location?: { directory?: string }
  time?: { created?: number; updated?: number }
}

export type BootstrapBatchResult = {
  status: ImportCursorRecord['status'] | 'uninitialized'
  deferred: boolean
  processedInBatch: number
  skippedInBatch: number
  importedInBatch: number
  cursor?: ImportCursorRecord
}

function sameDirectory(rawDir: string | undefined, expectedCanonical: string): boolean {
  if (!rawDir) return false
  try {
    return realpathSync(rawDir) === expectedCanonical
  } catch {
    return false
  }
}

function messageTimestamp(msg: Record<string, unknown>): number | undefined {
  const time = msg.time
  if (!time || typeof time !== 'object') return undefined
  const t = time as { completed?: unknown; created?: unknown }
  if (typeof t.completed === 'number' && Number.isFinite(t.completed)) return t.completed
  if (typeof t.created === 'number' && Number.isFinite(t.created)) return t.created
  return undefined
}

function inWindow(ts: number | undefined, cursor: ImportCursorRecord): boolean {
  if (cursor.mode === 'all') return true
  if (ts === undefined) return true
  return ts >= cursor.windowStart && ts <= cursor.windowEnd
}

type VerifiedCommandCandidate = {
  command: string
  kind: 'tool' | 'shell'
  sourceKey: string
  forkSourceKey?: string
  taskKey: string
}

function extractVerifiedCommandsFromSession(
  session: SessionInfoLike,
  messages: ReadonlyArray<unknown>,
  cursor: ImportCursorRecord,
): VerifiedCommandCandidate[] {
  const candidates: VerifiedCommandCandidate[] = []
  const forkId = session.fork?.sessionID

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    if (!inWindow(messageTimestamp(msg), cursor)) continue

    if (msg.type === 'shell') {
      if (
        msg.status === 'exited' &&
        msg.exit === 0 &&
        typeof msg.command === 'string' &&
        typeof msg.shellID === 'string'
      ) {
        candidates.push({
          command: msg.command,
          kind: 'shell',
          sourceKey: `${session.id}:${msg.shellID}`,
          forkSourceKey: forkId ? `${forkId}:${msg.shellID}` : undefined,
          taskKey: session.id,
        })
      }
      continue
    }

    if (msg.type === 'assistant' && Array.isArray(msg.content)) {
      const msgId = typeof msg.id === 'string' ? msg.id : session.id
      for (const rawPart of msg.content) {
        if (!rawPart || typeof rawPart !== 'object') continue
        const part = rawPart as {
          type?: unknown
          id?: unknown
          name?: unknown
          state?: { status?: unknown; input?: unknown; metadata?: unknown }
        }
        if (part.type !== 'tool' || typeof part.id !== 'string' || typeof part.name !== 'string') continue
        if (!part.state || typeof part.state !== 'object') continue
        const status = typeof part.state.status === 'string' ? part.state.status : ''
        if (!isSuccessfulToolResult(status, part.state)) continue
        const command = extractCommandFromToolInput(part.name, part.state.input)
        if (!command) continue
        candidates.push({
          command,
          kind: 'tool',
          sourceKey: `${session.id}:${part.id}`,
          forkSourceKey: forkId ? `${forkId}:${part.id}` : undefined,
          taskKey: `${session.id}:${msgId}`,
        })
      }
    }
  }

  return candidates
}

export type BootstrapRunner = ReturnType<typeof createBootstrapRunner>

/**
 * Bounded historical import runner with frozen 30-day default window,
 * cursor persistence, fork/live deduplication, exclusion respect, and load deferral.
 */
export function createBootstrapRunner(deps: {
  scope: ResolvedProjectScope
  continuity: Pick<
    ContinuityStore,
    | 'getImportCursor'
    | 'initImportCursor'
    | 'setImportStatus'
    | 'isSessionSeen'
    | 'hasObservationOrExclusion'
    | 'recordSessionBatchProgress'
  >
  memory: ReturnType<typeof scopedMemory>
  privateStore: Pick<PrivateMemoryStore, 'nextFactRevision'> & Partial<Pick<PrivateMemoryStore, 'getByFact'>>
  listSessions: (input: { limit: number; order: 'desc'; cursor?: string }) => Promise<{
    data: Array<SessionInfoLike>
    cursor?: { next?: string | null }
  }>
  getSessionContext: (sessionID: string) => Promise<ReadonlyArray<unknown>>
  isBusy: () => boolean
  leaseStore?: LeaseStore
  leaseOwner?: string
  leaseTtlMs?: number
  withMaintenanceTimeout?: <T>(fn: () => T) => T
  now?: () => number
}) {
  const now = deps.now ?? (() => Date.now())
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const leaseOwner = deps.leaseOwner ?? `bootstrap-pid-${process.pid}-${randomUUID().slice(0, 8)}`
  const withTimeout = deps.withMaintenanceTimeout ?? (<T>(fn: () => T) => fn())
  const scopedMem = deps.memory(deps.scope.id)
  let inFlight = false

  function startImport(mode: ImportMode): ImportCursorRecord {
    const ts = now()
    const windowStart = mode === 'recent' ? ts - DEFAULT_RECENT_WINDOW_MS : 0
    return deps.continuity.initImportCursor({
      scope: deps.scope.id,
      worktree: deps.scope.directory,
      mode,
      windowStart,
      windowEnd: ts,
      nowMs: ts,
    })
  }

  async function runBatch(opts?: {
    maxSessions?: number
    respectLoad?: boolean
  }): Promise<BootstrapBatchResult> {
    const initial = deps.continuity.getImportCursor(deps.scope.id, deps.scope.directory)
    if (!initial) {
      return {
        status: 'uninitialized',
        deferred: false,
        processedInBatch: 0,
        skippedInBatch: 0,
        importedInBatch: 0,
      }
    }
    if (initial.status === 'paused' || initial.status === 'completed') {
      return {
        status: initial.status,
        deferred: false,
        processedInBatch: 0,
        skippedInBatch: 0,
        importedInBatch: 0,
        cursor: initial,
      }
    }
    if (inFlight || (opts?.respectLoad !== false && deps.isBusy())) {
      return {
        status: initial.status,
        deferred: true,
        processedInBatch: 0,
        skippedInBatch: 0,
        importedInBatch: 0,
        cursor: initial,
      }
    }

    inFlight = true
    let leaseHeld = false
    let leaseLost = false
    let processedInBatch = 0
    let skippedInBatch = 0
    let importedInBatch = 0
    let latestCursor: ImportCursorRecord | undefined = initial

    try {
      if (deps.leaseStore) {
        leaseHeld = withTimeout(() => deps.leaseStore!.tryAcquire(deps.scope.id, leaseOwner, leaseTtlMs, now()))
        if (!leaseHeld) {
          return {
            status: initial.status,
            deferred: true,
            processedInBatch: 0,
            skippedInBatch: 0,
            importedInBatch: 0,
            cursor: initial,
          }
        }
      }

      const batchSize = Math.min(Math.max(opts?.maxSessions ?? 5, 1), 10)
      latestCursor = deps.continuity.setImportStatus(deps.scope.id, deps.scope.directory, 'running', now()) ?? initial

      const page = await deps.listSessions({
        limit: batchSize,
        order: 'desc',
        cursor: latestCursor.nextCursor ?? undefined,
      })
      if (deps.leaseStore && !withTimeout(() => deps.leaseStore!.renew(deps.scope.id, leaseOwner, leaseTtlMs, now()))) {
        leaseHeld = false
        return {
          status: latestCursor.status,
          deferred: true,
          processedInBatch: 0,
          skippedInBatch: 0,
          importedInBatch: 0,
          cursor: latestCursor,
        }
      }

      let allOlderThanWindow = page.data.length > 0
      let pausedMidBatch = false
      const seenFacts = new Set<string>()

      for (const session of page.data) {
        const current = deps.continuity.getImportCursor(deps.scope.id, deps.scope.directory)
        if (!current || current.status === 'paused') {
          pausedMidBatch = true
          latestCursor = current ?? latestCursor
          break
        }
        if (deps.continuity.isSessionSeen(deps.scope.id, session.id)) {
          allOlderThanWindow = false
          continue
        }

        const updatedAt = session.time?.updated ?? session.time?.created
        const withinSessionTime = current.mode !== 'recent' || typeof updatedAt !== 'number' || updatedAt >= current.windowStart
        if (withinSessionTime) {
          allOlderThanWindow = false
        }

        if (!withinSessionTime || !sameDirectory(session.location?.directory, deps.scope.directory)) {
          latestCursor = deps.continuity.recordSessionBatchProgress({
            scope: deps.scope.id,
            worktree: deps.scope.directory,
            sessionId: session.id,
            outcome: 'skipped',
            importedFactsDelta: 0,
            nowMs: now(),
          }) ?? latestCursor
          skippedInBatch++
          continue
        }

        const messages = await deps.getSessionContext(session.id)
        if (deps.leaseStore && !withTimeout(() => deps.leaseStore!.renew(deps.scope.id, leaseOwner, leaseTtlMs, now()))) {
          leaseLost = true
          leaseHeld = false
          break
        }
        const commands = extractVerifiedCommandsFromSession(session, messages, current)
        let importedForSession = 0

        for (let i = commands.length - 1; i >= 0; i--) {
          const cmd = commands[i]
          const extracted = extractVerifiedProjectFacts(cmd.command)
          const facts: Record<string, string> = {}
          for (const [name, value] of Object.entries(extracted)) {
            if (typeof value !== 'string') continue
            if (seenFacts.has(name)) continue
            if (deps.privateStore.getByFact?.(deps.scope.id, name)) continue
            if (deps.continuity.hasObservationOrExclusion(deps.scope.id, `fact:${name}`)) continue
            facts[name] = value
          }
          const factNames = Object.keys(facts)
          if (factNames.length === 0) continue

          const source = deterministicUuid(cmd.kind, cmd.sourceKey)
          if (deps.continuity.hasObservationOrExclusion(deps.scope.id, source)) continue
          if (cmd.forkSourceKey) {
            const forkSource = deterministicUuid(cmd.kind, cmd.forkSourceKey)
            if (deps.continuity.hasObservationOrExclusion(deps.scope.id, forkSource)) continue
          }

          const revision = deps.privateStore.nextFactRevision(deps.scope.id, factNames)
          const commit = scopedMem.prepare({
            origin: 'verified-project',
            owner: deps.scope.id,
            source,
            task: deterministicUuid('task', cmd.taskKey),
            revision,
            facts,
          })
          if (commit && commit() !== false) {
            for (const name of factNames) seenFacts.add(name)
            importedForSession += factNames.length
          }
        }

        latestCursor = deps.continuity.recordSessionBatchProgress({
          scope: deps.scope.id,
          worktree: deps.scope.directory,
          sessionId: session.id,
          outcome: 'processed',
          importedFactsDelta: importedForSession,
          nowMs: now(),
        }) ?? latestCursor
        processedInBatch++
        importedInBatch += importedForSession
      }

      if (!pausedMidBatch && !leaseLost) {
        const after = deps.continuity.getImportCursor(deps.scope.id, deps.scope.directory)
        const nextCursor = page.cursor?.next ?? null
        const completed = !nextCursor || page.data.length === 0 || (after?.mode === 'recent' && allOlderThanWindow)
        const nextStatus: ImportCursorRecord['status'] = after?.status === 'paused'
          ? 'paused'
          : completed
            ? 'completed'
            : 'idle'
        latestCursor = deps.continuity.recordSessionBatchProgress({
          scope: deps.scope.id,
          worktree: deps.scope.directory,
          nextCursor: completed ? null : nextCursor,
          status: nextStatus,
          nowMs: now(),
        }) ?? latestCursor
      }

      return {
        status: latestCursor?.status ?? 'idle',
        deferred: leaseLost,
        processedInBatch,
        skippedInBatch,
        importedInBatch,
        cursor: latestCursor,
      }
    } finally {
      if (leaseHeld && deps.leaseStore) {
        try {
          withTimeout(() => deps.leaseStore!.release(deps.scope.id, leaseOwner))
        } catch {
          // Best-effort lease release on shutdown or DB close.
        }
      }
      inFlight = false
    }
  }

  return {
    startImport,
    runBatch,
  }
}
