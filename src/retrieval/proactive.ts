import { validateMemoryBody } from '../privacy/filter.js'
import { sessionDigest, type AdmissionDecision } from '../storage/admission-types.js'
import type { AdmissionTraceBuffer } from './admission-trace.js'
import type { SqliteDb } from '../storage/db.js'
import type { LearningStore, ProcedureRecord } from '../storage/learning-store.js'

type Notice = { scope: string; taskKey: string; noticeKey: string; nowMs: number; generation?: string }

export function createProactiveNoticeBuffer(learning: Pick<LearningStore, 'hasProactiveNotice' | 'recordProactiveNotice'>,
  buffer?: AdmissionTraceBuffer) {
  const pending = new Map<string, Notice>()
  let overflow = 0

  function generation(scope: string, taskKey: string) {
    return buffer && JSON.stringify([buffer.generation?.(scope, sessionDigest(scope, taskKey)), buffer.noticeGeneration?.(scope)])
  }

  function hasSeen(scope: string, taskKey: string, noticeKey: string): boolean {
    const key = JSON.stringify([scope, taskKey, noticeKey])
    const notice = pending.get(key)
    if (notice && notice.generation === generation(scope, taskKey)) return true
    return learning.hasProactiveNotice(scope, taskKey, noticeKey)
  }

  function markSeen(scope: string, taskKey: string, noticeKey: string, nowMs = Date.now(), stamp = generation(scope, taskKey)): void {
    if (hasSeen(scope, taskKey, noticeKey)) return
    if (pending.size >= 500) {
      pending.delete(pending.keys().next().value!)
      overflow++
    }
    pending.set(JSON.stringify([scope, taskKey, noticeKey]), { scope, taskKey, noticeKey, nowMs, generation: stamp })
  }

  function discardSession(scope: string, taskKey: string): void {
    for (const [key, notice] of pending) {
      if (notice.scope === scope && notice.taskKey === taskKey) pending.delete(key)
    }
  }

  function hasSession(scope: string, taskKey: string): boolean {
    const stamp = generation(scope, taskKey)
    for (const notice of pending.values()) {
      if (notice.scope === scope && notice.taskKey === taskKey && notice.generation === stamp) return true
    }
    return false
  }

  function snapshot() {
    const entries = Array.from(pending)
    return {
      write() {
        let count = 0
        for (const [, n] of entries) {
          if (n.generation !== generation(n.scope, n.taskKey)) continue
          learning.recordProactiveNotice(n.scope, n.taskKey, n.noticeKey, n.nowMs)
          count++
        }
        return count
      },
      acknowledge() {
        for (const [key, n] of entries) if (pending.get(key) === n) pending.delete(key)
      },
    }
  }

  function flush(runImmediate: SqliteDb['runImmediate']): number {
    if (!pending.size) return 0
    const batch = snapshot()
    const count = runImmediate(batch.write)
    batch.acknowledge()
    return count
  }

  return { generation, hasSeen, markSeen, discardSession, hasSession, snapshot, flush,
    pendingCount: () => pending.size, overflowCount: () => overflow }
}

export type ProactiveCandidate = {
  line: string
  noticeKey: string
}

/**
 * Pick at most one deduplicated proactive suggestion or conflict notice without recording it yet.
 * Never surfaces candidate, invalidated, or archived procedures.
 */
export function pickProactiveCandidate(deps: {
  learning: Pick<LearningStore, 'listProcedures' | 'hasProactiveNotice'>
  hasSeenNotice?: LearningStore['hasProactiveNotice']
  scope: string
  taskKey: string
  queryTerms: readonly string[]
  maxChars: number
  duplicate?: (body: string) => boolean
  onFiltered?: (id: string, reason: AdmissionDecision) => void
  onSelected?: (record: ProcedureRecord) => void
}): ProactiveCandidate | undefined {
  if (deps.maxChars <= 0 || deps.queryTerms.length === 0) return undefined
  const hasSeen = deps.hasSeenNotice ?? deps.learning.hasProactiveNotice
  const querySet = new Set(deps.queryTerms.map((t) => t.toLowerCase()))

  const active = deps.learning.listProcedures(deps.scope, { statuses: ['active'], limit: 15 })
  for (const proc of active) {
    if (proc.scope !== deps.scope || proc.status !== 'active') continue
    if (proc.confidence < 0.7 || proc.reuseFailures > 0) { deps.onFiltered?.(proc.id, 'filtered_threshold'); continue }
    const matches = proc.triggerTerms.some((t) => querySet.has(t.toLowerCase()))
    if (!matches) { deps.onFiltered?.(proc.id, 'filtered_coverage'); continue }
    const noticeKey = `proc:${proc.id}:${proc.verifiedTasks}`
    if (hasSeen(deps.scope, deps.taskKey, noticeKey) || deps.duplicate?.(proc.guidance)) {
      deps.onFiltered?.(proc.id, 'filtered_duplicate')
      continue
    }
    const line = `- [suggestion/procedure conf ${proc.confidence.toFixed(2)}] ${proc.title}: ${proc.guidance} (recommendation only; confirm before acting)`
    const checked = validateMemoryBody(line)
    if (!checked.ok || line.length > deps.maxChars) {
      deps.onFiltered?.(proc.id, checked.ok ? 'filtered_budget' : 'filtered_grant')
      continue
    }
    deps.onSelected?.(proc)
    return { line, noticeKey }
  }

  const quarantined = deps.learning.listProcedures(deps.scope, { statuses: ['quarantined'], limit: 10 })
  for (const proc of quarantined) {
    if (proc.scope !== deps.scope || proc.status !== 'quarantined') continue
    const matches = proc.triggerTerms.some((t) => querySet.has(t.toLowerCase()))
    if (!matches) { deps.onFiltered?.(proc.id, 'filtered_coverage'); continue }
    const noticeKey = `conflict:${proc.category}`
    if (hasSeen(deps.scope, deps.taskKey, noticeKey) || deps.duplicate?.(proc.guidance)) {
      deps.onFiltered?.(proc.id, 'filtered_duplicate')
      continue
    }
    const line = `- [conflict/quarantined] Conflicting guidance in ${proc.category}; verify current project state before acting.`
    const checked = validateMemoryBody(line)
    if (!checked.ok || line.length > deps.maxChars) {
      deps.onFiltered?.(proc.id, checked.ok ? 'filtered_budget' : 'filtered_grant')
      continue
    }
    deps.onSelected?.(proc)
    return { line, noticeKey }
  }

  return undefined
}

/**
 * Select at most one deduplicated proactive suggestion or conflict notice for the current task.
 * Never surfaces candidate, invalidated, or archived procedures.
 */
export function selectProactiveLines(deps: {
  learning: Pick<LearningStore, 'listProcedures' | 'hasProactiveNotice' | 'recordProactiveNotice'>
  scope: string
  taskKey: string
  queryTerms: readonly string[]
  maxChars: number
  nowMs?: number
}): string[] {
  const picked = pickProactiveCandidate(deps)
  if (!picked) return []
  deps.learning.recordProactiveNotice(deps.scope, deps.taskKey, picked.noticeKey, deps.nowMs ?? Date.now())
  return [picked.line]
}
