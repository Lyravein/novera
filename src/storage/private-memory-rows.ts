import { legacyOriginFromEpistemic } from '../claims/state-machine.js'
import { deriveOpaqueMemoryId } from './opaque-id.js'

export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'procedure', 'note'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

export type MemoryEpistemicClass =
  | 'verified_observation'
  | 'user_asserted'
  | 'agent_inferred'
  | 'imported'
  | 'derived'

export type ClaimStatus =
  | 'candidate'
  | 'active'
  | 'suspect'
  | 'conflicted'
  | 'quarantined'
  | 'invalidated'
  | 'retired'
  | 'archived'

export type PrivateMemoryItem = {
  id: number
  opaqueId: string
  scope: string
  fact: string
  revision: number
  body: string
  kind: MemoryKind
  origin: 'verified-project' | 'explicit-user'
  epistemicClass: MemoryEpistemicClass
  status: ClaimStatus
  typedKey: string | null
  userOverride: boolean
  fingerprint: string | null
  createdAt: number
  updatedAt: number
}

export type MemoryRow = {
  id: number
  scope: string
  fact: string
  revision: number
  body: string
  kind: MemoryKind | null
  epistemic_class: MemoryEpistemicClass | null
  created_at: number | null
  updated_at: number | null
  claim_status: ClaimStatus | null
  typed_key: string | null
  user_override: number | null
  fingerprint: string | null
}

function effectiveEpistemicClass(row: MemoryRow): MemoryEpistemicClass {
  return row.epistemic_class ?? 'verified_observation'
}

function effectiveStatus(row: MemoryRow): ClaimStatus {
  return row.claim_status ?? 'active'
}

export function toItem(row: MemoryRow): PrivateMemoryItem {
  const epistemicClass = effectiveEpistemicClass(row)
  return {
    id: row.id,
    opaqueId: deriveOpaqueMemoryId(row.scope, row.fact, row.revision),
    scope: row.scope,
    fact: row.fact,
    revision: row.revision,
    body: row.body,
    kind: row.kind ?? 'fact',
    origin: legacyOriginFromEpistemic(epistemicClass) === 'explicit-user' ? 'explicit-user' : 'verified-project',
    epistemicClass,
    status: effectiveStatus(row),
    typedKey: row.typed_key ?? null,
    userOverride: row.user_override === 1,
    fingerprint: row.fingerprint ?? null,
    createdAt: row.created_at ?? 0,
    updatedAt: row.updated_at ?? 0,
  }
}

export type RowSql = { columns: string; joins: string; claimEligible: string }

export function buildRowSql({ claims, meta, epistemic }: { claims: boolean; meta: boolean; epistemic: boolean }): RowSql {
  const metaColumns = epistemic
    ? 'mm.kind, mm.epistemic_class, mm.created_at, mm.updated_at'
    : "mm.kind, CASE mm.origin WHEN 'explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END AS epistemic_class, mm.created_at, mm.updated_at"
  const columns = `m.id, m.scope, m.fact, m.revision, m.body, ${meta ? metaColumns : 'NULL AS kind, NULL AS epistemic_class, NULL AS created_at, NULL AS updated_at'}, ${claims ? 'mc.status AS claim_status, mc.typed_key, mc.user_override, mc.fingerprint' : 'NULL AS claim_status, NULL AS typed_key, NULL AS user_override, NULL AS fingerprint'}`
  const joins = `${meta ? 'LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact' : ''}
  ${claims ? 'LEFT JOIN memory_claims mc ON mc.scope=m.scope AND mc.fact=m.fact' : ''}`
  const claimEligible = claims ? "AND (mc.fact IS NULL OR mc.status='active')" : ''
  return { columns, joins, claimEligible }
}

export function clampLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) return 20
  return Math.min(limit, 50)
}

export function sanitizeFtsQuery(raw: string): string | undefined {
  const cleaned = raw.replace(/["\x00-\x1f\x7f]/g, ' ').trim()
  if (!cleaned || cleaned.length > 128) return undefined
  return `"${cleaned}"`
}

export function sanitizeFtsTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>()
  const safeTerms: string[] = []
  for (const raw of terms) {
    const term = raw.trim().toLowerCase()
    if (!/^[a-z0-9_-]{2,32}$/.test(term) || seen.has(term)) continue
    seen.add(term)
    safeTerms.push(`"${term}"`)
    if (safeTerms.length >= 12) break
  }
  return safeTerms
}
