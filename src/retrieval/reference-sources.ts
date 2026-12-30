import { createHash } from 'node:crypto'
import { graphifyRevision } from '../integrations/graphify.js'
import { sessionDigest } from '../storage/admission-types.js'
import type { CheckpointRecord, ContinuityStore } from '../storage/continuity-store.js'
import type { DataClass, GrantStore } from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import type { SkillStore } from '../storage/skill-store.js'

export type MemoryReferenceSource = {
  surface: 'memory'; scope: string; dataClass: DataClass; fact: string; opaqueId: string;
  revision: number; signature: string
}
export type ReferenceSource = { scope: string; dataClass: DataClass } & (
  | MemoryReferenceSource
  | { surface: 'checkpoint'; id: string; revision: number; signature: string; expiresAt?: number | null; activeRefs: MemoryReferenceSource[] }
  | { surface: 'proactive'; id: string; signature: string }
  | { surface: 'companion'; id: string; targetSkillId: string; signature: string }
  | { surface: 'graphify'; signature: string }
)

export type SourceStores = {
  grants: Pick<GrantStore, 'canDisclose' | 'policyRevision'> &
    Partial<Pick<GrantStore, 'changeStamp' | 'disclosureDeadline'>>
  privateStore: Pick<PrivateMemoryStore, 'getByFact' | 'scopeRevision'> &
    Partial<Pick<PrivateMemoryStore, 'changeStamp'>>
  continuity?: Pick<ContinuityStore, 'getCheckpoint'> & Partial<Pick<ContinuityStore, 'continuityRevision'>>
  learning?: Pick<LearningStore, 'getSettings' | 'getProcedure'> & Partial<Pick<LearningStore, 'learningRevision'>>
  skills?: Pick<SkillStore, 'getCompanion'> & Partial<Pick<SkillStore, 'skillRevision'>>
  companionsReady?: () => boolean
  traceBuffer?: { generation?: (scope: string, sessionHash?: string) => string }
}

export type SourceGenerationInput = {
  worktree?: string
  sessionId?: string
  sessionHash?: string
  memory?: boolean
  globalMemory?: boolean
  continuity?: boolean
  learning?: boolean
  skills?: boolean
  graphify?: boolean
}

export function sourcesGeneration(stores: SourceStores, scope: string, input: SourceGenerationInput = {}) {
  const { worktree } = input
  return JSON.stringify([
    stores.grants.policyRevision(scope),
    stores.grants.policyRevision(GLOBAL_SCOPE),
    input.memory ? stores.privateStore.scopeRevision(scope) : undefined,
    input.globalMemory ? stores.privateStore.scopeRevision(GLOBAL_SCOPE) : undefined,
    input.continuity && worktree ? stores.continuity?.continuityRevision?.(scope, worktree) : undefined,
    input.learning ? stores.learning?.learningRevision?.(scope) : undefined,
    input.skills ? stores.skills?.skillRevision?.(scope) : undefined,
    input.graphify && worktree ? graphifyRevision(worktree) : undefined,
    stores.traceBuffer?.generation?.(scope, input.sessionHash ??
      (input.sessionId ? sessionDigest(scope, input.sessionId) : undefined)),
    stores.traceBuffer?.generation?.(GLOBAL_SCOPE),
  ])
}

// Ephemeral only. Restore can replace the body without changing its revision number.
export function sourceSignature(record: unknown) {
  return createHash('sha256').update(JSON.stringify(record ?? null)).digest('hex')
}

export function memorySource(item: PrivateMemoryItem, dataClass: DataClass): MemoryReferenceSource {
  const { fact, scope, opaqueId, revision, kind, origin, body, status, epistemicClass } = item
  return {
    surface: 'memory', scope, dataClass, fact, opaqueId, revision,
    signature: sourceSignature([kind, origin, body, status ?? 'active', epistemicClass ?? null]),
  }
}

export function checkpointSource(record: CheckpointRecord, activeRefs: readonly MemoryReferenceSource[] = []): ReferenceSource {
  const refs = new Map(activeRefs.map(ref => [ref.fact, ref]))
  return { surface: 'checkpoint', scope: record.scope, dataClass: 'project-fact', id: record.id,
    revision: record.revision, signature: sourceSignature(record),
    expiresAt: record.cardKind === 'session_card' ? record.expiresAt ?? 0 : null,
    activeRefs: record.memoryRefs.filter(key => refs.has(key)).map(key => refs.get(key)!) }
}

type CurrentInput = {
  worktree: string; destination: string; isApprovedLocal: boolean; nowMs?: number
}

function permitted(stores: SourceStores, input: CurrentInput, scope: string, dataClass: DataClass, nowMs: number | undefined = input.nowMs) {
  if (!input.isApprovedLocal && stores.learning?.getSettings(scope).localOnlyDisclosure === true) return false
  return stores.grants.canDisclose({ scope, purpose: 'chat', dataClass,
    destination: input.destination, isApprovedLocal: input.isApprovedLocal, nowMs })
}

export function sourcePermitted(stores: SourceStores, input: CurrentInput, scope: string, dataClass: DataClass, nowMs?: number) {
  return permitted(stores, input, scope, dataClass, nowMs)
}

function memoryContentCurrent(stores: SourceStores, source: MemoryReferenceSource) {
  const current = stores.privateStore.getByFact(source.scope, source.fact)
  return !!current && (current.status ?? 'active') === 'active' &&
    current.revision === source.revision && current.opaqueId === source.opaqueId &&
    memorySource(current, source.dataClass).signature === source.signature
}

export function sourcesUnexpired(sources: readonly ReferenceSource[], nowMs = Date.now()): boolean {
  return sources.every(source => source.surface !== 'checkpoint' || source.expiresAt == null || source.expiresAt > nowMs)
}

export function sourcesContentCurrent(stores: SourceStores, input: CurrentInput, sources: readonly ReferenceSource[]) {
  return sources.every((source) => {
    const { scope, signature } = source
    switch (source.surface) {
      case 'memory':
        return memoryContentCurrent(stores, source)
      case 'checkpoint': {
        const checkpoint = stores.continuity?.getCheckpoint(scope, input.worktree, source.id)
        return !!checkpoint && (checkpoint.cardKind !== 'session_card' ||
          checkpoint.expiresAt !== null && checkpoint.expiresAt > (input.nowMs ?? Date.now())) && sourceSignature(checkpoint) === signature &&
          source.activeRefs.every((ref) => memoryContentCurrent(stores, ref))
      }
      case 'proactive':
        return sourceSignature(stores.learning?.getProcedure(scope, source.id)) === signature
      case 'companion':
        return (stores.companionsReady?.() ?? true) && sourceSignature(stores.skills?.getCompanion(scope, source.targetSkillId)) === signature
      case 'graphify':
        return graphifyRevision(input.worktree) === signature
    }
  })
}

export function sourcesDisclosable(
  stores: SourceStores,
  input: CurrentInput,
  sources: readonly ReferenceSource[],
  nowMs?: number,
) {
  const checks: Array<{ scope: string; dataClass: DataClass }> = []
  for (const source of sources) {
    checks.push({ scope: source.scope, dataClass: source.dataClass })
    if (source.surface === 'checkpoint') {
      for (const ref of source.activeRefs) checks.push({ scope: ref.scope, dataClass: ref.dataClass })
    }
  }
  const finalNow = nowMs ?? input.nowMs ?? Date.now()
  return checks.every(({ scope, dataClass }) => permitted(stores, input, scope, dataClass, finalNow))
}

export type PermissionCheck = { scope: string; dataClass: DataClass; allowed: boolean }

export function sourcesAuthorityStamp(stores: SourceStores): string | undefined {
  return (stores.grants.changeStamp ?? stores.privateStore.changeStamp)?.()
}

export function sourcePermissionChecks(
  stores: SourceStores,
  input: CurrentInput,
  sources: readonly ReferenceSource[],
  nowMs?: number,
): PermissionCheck[] {
  const checks: PermissionCheck[] = []
  for (const source of sources) {
    checks.push({ scope: source.scope, dataClass: source.dataClass,
      allowed: permitted(stores, input, source.scope, source.dataClass, nowMs) })
    if (source.surface === 'checkpoint') {
      for (const ref of source.activeRefs) {
        checks.push({ scope: ref.scope, dataClass: ref.dataClass,
          allowed: permitted(stores, input, ref.scope, ref.dataClass, nowMs) })
      }
    }
  }
  return checks
}

export function finalizeSourceAuthority(
  stores: SourceStores,
  input: CurrentInput,
  options: {
    stamp: string | undefined
    blocked: () => boolean
    checks: readonly PermissionCheck[]
    nowMs?: number
  },
): { mutated: boolean; stampChanged: boolean; allowed: boolean[]; freshNow: number } {
  const queryNow = options.nowMs ?? input.nowMs
  const deadlines = options.checks.map((check) => {
    if (!check.allowed) return undefined
    if (typeof stores.grants.disclosureDeadline === 'function') {
      return stores.grants.disclosureDeadline({
        scope: check.scope, purpose: 'chat', dataClass: check.dataClass,
        destination: input.destination, isApprovedLocal: input.isApprovedLocal, nowMs: queryNow,
      })
    }
    return permitted(stores, input, check.scope, check.dataClass, queryNow) ? null : undefined
  })
  const blockedNow = options.blocked()
  const after = sourcesAuthorityStamp(stores)
  const stampChanged = options.stamp !== undefined && after !== options.stamp
  const mutated = blockedNow || stampChanged
  const freshNow = input.nowMs ?? Date.now()
  const allowed = options.checks.map((check, index) => {
    if (mutated || !check.allowed) return false
    const deadline = deadlines[index]
    return deadline !== undefined && (deadline === null || deadline > freshNow)
  })
  return { mutated, stampChanged, allowed, freshNow }
}

export function sourcesCurrent(stores: SourceStores, input: CurrentInput, sources: readonly ReferenceSource[]) {
  const stamp = sourcesAuthorityStamp(stores)
  const nowMs = input.nowMs ?? Date.now()
  const current = sourcesContentCurrent(stores, input, sources)
  const checks = sourcePermissionChecks(stores, input, sources, nowMs)
  const authority = finalizeSourceAuthority(stores, input, {
    stamp, blocked: () => false, checks, nowMs,
  })
  return current && sourcesUnexpired(sources, authority.freshNow) && !authority.mutated && authority.allowed.every(Boolean)
}
