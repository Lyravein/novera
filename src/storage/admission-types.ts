import { createHash } from 'node:crypto'

export const ABSTAIN_REASONS = [
  'no_candidates', 'below_threshold', 'duplicate_of_context', 'already_known', 'gate_blocked',
  'budget_too_small', 'conflicted_only', 'scope_unknown', 'user_disabled', 'holdout', 'no_intent', 'disabled_by_policy',
] as const
export const SURFACES = ['memory', 'checkpoint', 'proactive', 'companion', 'graphify'] as const
export const DECISIONS = ['injected', 'filtered_threshold', 'filtered_coverage', 'filtered_budget',
  'filtered_grant', 'filtered_duplicate', 'filtered_revision'] as const
export const TRIGGERS = ['first_turn', 'new_user_turn', 'post_compaction', 'scope_shift',
  'budget_shift', 'hard_invalidation', 'reused'] as const
export const OUTCOMES = ['injected', 'abstained', 'reused', 'skipped_slow', 'error'] as const
export type AbstainReason = typeof ABSTAIN_REASONS[number]
export type AdmissionSurface = typeof SURFACES[number]
export type AdmissionTrigger = typeof TRIGGERS[number]
export type AdmissionDecision = typeof DECISIONS[number]
export type SurfacePolicy = Partial<Record<AdmissionSurface, boolean>>

export type AdmissionItemDraft = {
  sourceScope: string
  opaqueId: string
  surface: AdmissionSurface
  decision: AdmissionDecision
  score: number | null
  rankPos: number | null
}

export type AdmissionEventDraft = {
  id: string
  scope: string
  sessionHash: string
  turnId: string
  triggerKind: AdmissionTrigger
  outcome: typeof OUTCOMES[number]
  abstainReason: AbstainReason | null
  queryTermCount: number
  candidateCount: number
  selectedCount: number
  estimatedTokens: number
  budgetTokens: number
  latencyMs: number
  injectionPosition: 'system' | 'user_tail'
  createdAt: number
  items: AdmissionItemDraft[]
}
export type AdmissionTraceRecord = AdmissionEventDraft

export function sessionDigest(scope: string, sessionId: string) {
  return createHash('sha256').update(`session\0${scope}\0${sessionId}`).digest('hex')
}

export function auxiliaryId(scope: string, surface: AdmissionSurface, id: string) {
  return 'a_' + createHash('sha256').update(`${scope}\0${surface}\0${id}`).digest('hex').slice(0, 16)
}
