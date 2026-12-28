import { randomUUID } from 'node:crypto'
import type { AdmissionTraceStore } from '../storage/admission-store.js'
import { auxiliaryId, sessionDigest, type AdmissionEventDraft, type AdmissionItemDraft,
  type AdmissionTrigger, type AbstainReason } from '../storage/admission-types.js'
import type { SqliteDb } from '../storage/db.js'
import { GLOBAL_SCOPE, isValidScope } from '../storage/scope.js'
import { sourcesCurrent, type ReferenceSource, type SourceStores } from './reference-sources.js'

export * from '../storage/admission-types.js'
export type AdmissionTraceBuffer = ReturnType<typeof createAdmissionTraceBuffer>

type Stamp = { owner: string; global?: string }
type Pending = { event: AdmissionEventDraft; stamp: Stamp; valid?: () => boolean }

export function createAdmissionTraceBuffer(store: AdmissionTraceStore, maxBuffered = 500) {
  const capacity = Math.min(500, Math.max(1, Math.trunc(maxBuffered) || 500))
  const pending = new Map<string, Pending>()
  let unknown = 0
  function capture(scope: string, sessionHash: string, global = true): Stamp {
    return { owner: store.generation?.(scope, sessionHash), global: global ? store.generation?.(GLOBAL_SCOPE) : undefined }
  }
  function current({ event, stamp, valid }: Pending) {
    if (valid && !valid()) return false
    return stamp.owner === store.generation?.(event.scope, event.sessionHash) &&
      (stamp.global === undefined || stamp.global === store.generation?.(GLOBAL_SCOPE))
  }
  function push(event: AdmissionEventDraft, stamp?: Stamp, valid?: () => boolean) {
    const global = event.items.some(item => item.sourceScope === GLOBAL_SCOPE)
    const start = stamp ?? capture(event.scope, event.sessionHash, global)
    if (!pending.has(event.id) && pending.size >= capacity) pending.delete(pending.keys().next().value!)
    pending.set(event.id, { event, stamp: global ? start : { owner: start.owner }, valid })
  }
  function snapshotPending(scope: string) {
    return [...pending.values()].filter(entry => entry.event.scope === scope && current(entry)).map(entry => entry.event)
  }
  function listRecent(scope: string, opts: { limit?: number; onlyAbstained?: boolean } = {}) {
    const rows = new Map<string, AdmissionEventDraft & { pending: boolean }>()
    for (const event of snapshotPending(scope)) rows.set(event.id, { ...event, pending: true })
    for (const event of store.listRecent(scope, opts)) rows.set(event.id, { ...event, pending: false })
    return [...rows.values()].filter(e => !opts.onlyAbstained || e.outcome === 'abstained')
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, opts.limit ?? 10))
  }
  function snapshot() {
    const entries = [...pending.values()]
    return {
      write: () => store.recordBatch(entries.filter(current).map(entry => entry.event)),
      acknowledge() {
        for (const entry of entries) if (pending.get(entry.event.id) === entry) pending.delete(entry.event.id)
      },
    }
  }
  function flush(runImmediate: SqliteDb['runImmediate']) {
    if (!pending.size) return 0
    const batch = snapshot()
    const count = runImmediate(batch.write)
    batch.acknowledge()
    return count
  }
  function discardSession(scope: string, sessionId: string) {
    const digest = sessionDigest(scope, sessionId)
    for (const [id, { event }] of pending) if (event.scope === scope && event.sessionHash === digest) pending.delete(id)
  }
  return { push, capture, snapshot, snapshotPending, listRecent, flush, discardSession, pendingCount: () => pending.size,
    sessionGeneration: store.sessionGeneration, generation: store.generation,
    scopeUnknown() { unknown++ }, unknownCount: () => unknown }
}

export type TraceInput = {
  projectScope: string; sessionId?: string; worktree?: string; destination: string; isApprovedLocal: boolean
  turnId?: string; triggerKind?: AdmissionTrigger; injectionPosition?: AdmissionEventDraft['injectionPosition']; nowMs?: number
}

// Capture only selected identities and disclosure parameters, never the original request or its messages.
function validator(stores: SourceStores, { projectScope, worktree, destination, isApprovedLocal }: TraceInput,
  sources: readonly ReferenceSource[]) {
  return () => (isApprovedLocal || !stores.learning?.getSettings(projectScope).localOnlyDisclosure) &&
    sourcesCurrent(stores, { worktree: worktree ?? '', destination, isApprovedLocal }, sources)
}

export function beginAdmission(buffer: AdmissionTraceBuffer | undefined, input: TraceInput, stores: SourceStores) {
  const scope = input.projectScope
  const start = performance.now()
  const elapsed = () => Math.max(0, Math.round(performance.now() - start))
  const sessionHash = sessionDigest(scope, input.sessionId ?? '')
  const stamp = buffer?.capture(scope, sessionHash)
  const items = new Map<string, AdmissionItemDraft>()
  let done = false
  function item(row: AdmissionItemDraft) { items.set(row.surface + row.opaqueId, row) }
  function finish(outcome: AdmissionEventDraft['outcome'], abstainReason: AbstainReason | null,
    sources: readonly ReferenceSource[] = [], block?: string): undefined {
    if (!buffer || done) return
    done = true
    if (!isValidScope(scope) || scope === GLOBAL_SCOPE) { buffer.scopeUnknown(); return }
    for (const source of sources) {
      const { surface, scope: sourceScope } = source
      const opaqueId = source.surface === 'memory' ? source.opaqueId :
        auxiliaryId(scope, surface, source.surface === 'graphify' ? 'summary' : source.id)
      const prev = items.get(surface + opaqueId)
      item({ sourceScope, opaqueId, surface, decision: 'injected', rankPos: prev?.rankPos ?? null, score: prev?.score ?? null })
    }
    buffer.push({ id: randomUUID(), scope, sessionHash, turnId: input.turnId ?? randomUUID(),
      triggerKind: input.triggerKind ?? 'first_turn', outcome, abstainReason, queryTermCount: attempt.queryTermCount,
      candidateCount: items.size, selectedCount: sources.length, estimatedTokens: Math.ceil((block?.length ?? 0) / 4),
      budgetTokens: attempt.budgetTokens, latencyMs: elapsed(),
      injectionPosition: input.injectionPosition ?? 'system', createdAt: input.nowMs ?? Date.now(), items: [...items.values()] },
      stamp, sources.length ? validator(stores, input, sources) : undefined)
  }
  const attempt = { item, finish, stamp, elapsed, queryTermCount: 0, budgetTokens: 0, items }
  return attempt
}
