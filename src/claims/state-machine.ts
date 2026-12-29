export const CLAIM_STATUSES = [
  'candidate',
  'active',
  'suspect',
  'conflicted',
  'quarantined',
  'invalidated',
  'retired',
  'archived',
] as const

export type ClaimStatus = (typeof CLAIM_STATUSES)[number]

export const EPISTEMIC_CLASSES = [
  'verified_observation',
  'user_asserted',
  'agent_inferred',
  'imported',
  'derived',
] as const

export type EpistemicClass = (typeof EPISTEMIC_CLASSES)[number]

export type TransitionActor = 'user' | 'system' | 'validator' | 'maintenance'

export type AdmissionBehavior = 'eligible' | 'suppressed' | 'conflict_notice' | 'excluded'

export type PurgeBehavior = 'hard_delete' | 'tombstone_and_delete'

export interface ClaimTransitionRule {
  from: ClaimStatus
  to: ClaimStatus
  actor: TransitionActor
  trigger: string
  requiredEvidence: string
  admissionBehavior: AdmissionBehavior
  rollbackPath: string
  purgeBehavior: PurgeBehavior
}

export const CLAIM_TRANSITION_TABLE: readonly ClaimTransitionRule[] = [
  {
    from: 'candidate',
    to: 'active',
    actor: 'user',
    trigger: 'explicit_confirmation',
    requiredEvidence: 'explicit_user_assertion',
    admissionBehavior: 'eligible',
    rollbackPath: 'demote to suspect on fingerprint_drift',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'candidate',
    to: 'archived',
    actor: 'maintenance',
    trigger: 'stale_candidate',
    requiredEvidence: 'retention_window_elapsed',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual relink request',
    purgeBehavior: 'hard_delete',
  },
  {
    from: 'suspect',
    to: 'active',
    actor: 'validator',
    trigger: 'reverified_match',
    requiredEvidence: 'verification_trace',
    admissionBehavior: 'eligible',
    rollbackPath: 'demote to suspect on fingerprint_drift',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'suspect',
    to: 'invalidated',
    actor: 'validator',
    trigger: 'source_invalidated',
    requiredEvidence: 'invalidation_evidence',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual review request',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'active',
    to: 'suspect',
    actor: 'validator',
    trigger: 'fingerprint_drift',
    requiredEvidence: 'drift_record',
    admissionBehavior: 'suppressed',
    rollbackPath: 'validator reverified_match',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'active',
    to: 'invalidated',
    actor: 'validator',
    trigger: 'source_invalidated',
    requiredEvidence: 'invalidation_evidence',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual review request',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'active',
    to: 'conflicted',
    actor: 'system',
    trigger: 'typed_key_contradiction',
    requiredEvidence: 'contradicting_claims',
    admissionBehavior: 'conflict_notice',
    rollbackPath: 'user resolve_keep_user',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'active',
    to: 'retired',
    actor: 'user',
    trigger: 'user_retire',
    requiredEvidence: 'user_retire_request',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual relink request',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'conflicted',
    to: 'active',
    actor: 'user',
    trigger: 'resolve_keep_user',
    requiredEvidence: 'user_resolution',
    admissionBehavior: 'eligible',
    rollbackPath: 'demote to suspect on fingerprint_drift',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'conflicted',
    to: 'quarantined',
    actor: 'system',
    trigger: 'unresolved_conflict',
    requiredEvidence: 'conflict_trace',
    admissionBehavior: 'suppressed',
    rollbackPath: 'user release_quarantine',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'quarantined',
    to: 'active',
    actor: 'user',
    trigger: 'release_quarantine',
    requiredEvidence: 'user_resolution',
    admissionBehavior: 'eligible',
    rollbackPath: 'demote to suspect on fingerprint_drift',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'quarantined',
    to: 'invalidated',
    actor: 'validator',
    trigger: 'source_invalidated',
    requiredEvidence: 'invalidation_evidence',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual review request',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'invalidated',
    to: 'retired',
    actor: 'maintenance',
    trigger: 'retention_expired',
    requiredEvidence: 'retention_window_elapsed',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual review request',
    purgeBehavior: 'tombstone_and_delete',
  },
  {
    from: 'retired',
    to: 'archived',
    actor: 'maintenance',
    trigger: 'archive_aged',
    requiredEvidence: 'archive_window_elapsed',
    admissionBehavior: 'excluded',
    rollbackPath: 'manual relink request',
    purgeBehavior: 'tombstone_and_delete',
  },
]

export function canTransitionClaim(
  from: ClaimStatus,
  to: ClaimStatus,
  actor: TransitionActor,
  trigger: string,
): ClaimTransitionRule | undefined {
  // ponytail: linear scan over 14 rules; add an index map only if policy grows large.
  return CLAIM_TRANSITION_TABLE.find(
    (rule) => rule.from === from && rule.to === to && rule.actor === actor && rule.trigger === trigger,
  )
}

export function assertTransition(
  from: ClaimStatus,
  to: ClaimStatus,
  actor: TransitionActor,
  trigger: string,
): ClaimTransitionRule {
  const rule = canTransitionClaim(from, to, actor, trigger)
  if (!rule) {
    throw new Error(`Disallowed claim transition: ${from} -> ${to} by ${actor} (${trigger})`)
  }
  return rule
}

export function isAdmissibleClaimStatus(status: string): boolean {
  return status === 'active'
}

const EPISTEMIC_TO_ORIGIN: Readonly<Partial<Record<EpistemicClass, string>>> = {
  verified_observation: 'verified-project',
  user_asserted: 'explicit-user',
}

const ORIGIN_TO_EPISTEMIC: Readonly<Partial<Record<string, EpistemicClass>>> = {
  'verified-project': 'verified_observation',
  'explicit-user': 'user_asserted',
}

export function legacyOriginFromEpistemic(epistemic: EpistemicClass): string | undefined {
  if (typeof epistemic !== 'string' || !Object.hasOwn(EPISTEMIC_TO_ORIGIN, epistemic)) return undefined
  return EPISTEMIC_TO_ORIGIN[epistemic]
}

export function epistemicFromLegacyOrigin(origin: string): EpistemicClass | undefined {
  if (typeof origin !== 'string' || !Object.hasOwn(ORIGIN_TO_EPISTEMIC, origin)) return undefined
  return ORIGIN_TO_EPISTEMIC[origin]
}
