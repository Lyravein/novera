import { validateMemoryBody } from '../privacy/filter.js'
import type { LearningStore } from '../storage/learning-store.js'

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
  scope: string
  taskKey: string
  queryTerms: readonly string[]
  maxChars: number
}): ProactiveCandidate | undefined {
  if (deps.maxChars <= 0 || deps.queryTerms.length === 0) return undefined
  const querySet = new Set(deps.queryTerms.map((t) => t.toLowerCase()))

  const active = deps.learning.listProcedures(deps.scope, { statuses: ['active'], limit: 15 })
  for (const proc of active) {
    if (proc.confidence < 0.7 || proc.reuseFailures > 0) continue
    const matches = proc.triggerTerms.some((t) => querySet.has(t.toLowerCase()))
    if (!matches) continue
    const noticeKey = `proc:${proc.id}:${proc.verifiedTasks}`
    if (deps.learning.hasProactiveNotice(deps.scope, deps.taskKey, noticeKey)) continue
    const line = `- [suggestion/procedure conf ${proc.confidence.toFixed(2)}] ${proc.title}: ${proc.guidance} (recommendation only; confirm before acting)`
    const checked = validateMemoryBody(line)
    if (!checked.ok || line.length > deps.maxChars) continue
    return { line, noticeKey }
  }

  const quarantined = deps.learning.listProcedures(deps.scope, { statuses: ['quarantined'], limit: 10 })
  for (const proc of quarantined) {
    const matches = proc.triggerTerms.some((t) => querySet.has(t.toLowerCase()))
    if (!matches) continue
    const noticeKey = `conflict:${proc.category}`
    if (deps.learning.hasProactiveNotice(deps.scope, deps.taskKey, noticeKey)) continue
    const line = `- [conflict/quarantined] Conflicting guidance in ${proc.category}; verify current project state before acting.`
    const checked = validateMemoryBody(line)
    if (!checked.ok || line.length > deps.maxChars) continue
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
