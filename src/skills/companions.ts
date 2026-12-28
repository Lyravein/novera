import type { AdmissionDecision } from '../storage/admission-types.js'
import { validateMemoryBody } from '../privacy/filter.js'
import type { SkillStore, SkillCompanionRecord } from '../storage/skill-store.js'
import { fingerprintContent, type InstalledSkillRef } from './validator.js'

/**
 * Reconcile stored companion guidance against installed manual skills:
 * mark needs_revalidation when target content changes, suspend when missing,
 * and restore active when an unchanged target reappears.
 */
export function reconcileCompanions(deps: {
  store: Pick<SkillStore, 'listCompanions' | 'setCompanionStatus'>
  scope: string
  installedManualSkills: readonly InstalledSkillRef[]
  nowMs?: number
}): boolean {
  const nowMs = deps.nowMs ?? Date.now()
  const manualById = new Map<string, InstalledSkillRef>()
  for (const skill of deps.installedManualSkills) {
    if (!skill.id.startsWith('novera-')) {
      manualById.set(skill.id, skill)
    }
  }

  let changed = false
  for (const comp of deps.store.listCompanions(deps.scope, { limit: 50 })) {
    const target = manualById.get(comp.targetSkillId)
    if (!target) {
      if (comp.status !== 'suspended' && deps.store.setCompanionStatus(deps.scope, comp.targetSkillId, 'suspended', nowMs)) {
        changed = true
      }
      continue
    }

    const currentFp = fingerprintContent(target.content)
    if (currentFp !== comp.targetFingerprint) {
      if (
        comp.status !== 'needs_revalidation' &&
        deps.store.setCompanionStatus(deps.scope, comp.targetSkillId, 'needs_revalidation', nowMs)
      ) {
        changed = true
      }
    } else if (comp.status === 'suspended') {
      if (deps.store.setCompanionStatus(deps.scope, comp.targetSkillId, 'active', nowMs)) {
        changed = true
      }
    }
  }
  return changed
}

/**
 * Select at most one active companion guidance line matching the current objective.
 * Never surfaces companions needing revalidation or suspended companions.
 */
export function selectCompanionLines(deps: {
  store: Pick<SkillStore, 'listCompanions'>
  scope: string
  queryTerms: readonly string[]
  maxChars: number
  duplicate?: (body: string) => boolean
  onFiltered?: (id: string, reason: AdmissionDecision) => void
  onSelected?: (record: SkillCompanionRecord) => void
}): string[] {
  if (deps.maxChars <= 0 || deps.queryTerms.length === 0) return []
  const querySet = new Set(deps.queryTerms.map((t) => t.toLowerCase()))
  const active = deps.store.listCompanions(deps.scope, { statuses: ['active'], limit: 30 })

  for (const comp of active) {
    if (comp.scope !== deps.scope || comp.status !== 'active') continue
    const idTokens = comp.targetSkillId.toLowerCase().match(/[a-z0-9_-]{2,32}/g) ?? []
    const matches =
      idTokens.some((tok) => querySet.has(tok)) ||
      comp.triggerTerms.some((term) => querySet.has(term.toLowerCase()))
    if (!matches) { deps.onFiltered?.(comp.id, 'filtered_coverage'); continue }
    if (deps.duplicate?.(comp.guidance)) { deps.onFiltered?.(comp.id, 'filtered_duplicate'); continue }
    const line = `- [skill-companion/${comp.targetSkillId}] ${comp.guidance}`
    const checked = validateMemoryBody(line)
    if (!checked.ok || line.length > deps.maxChars) {
      deps.onFiltered?.(comp.id, checked.ok ? 'filtered_budget' : 'filtered_grant')
      continue
    }
    deps.onSelected?.(comp)
    return [line]
  }
  return []
}
