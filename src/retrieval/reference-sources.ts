import { createHash } from 'node:crypto'
import { graphifyRevision } from '../integrations/graphify.js'
import type { CheckpointRecord, ContinuityStore } from '../storage/continuity-store.js'
import type { DataClass, GrantStore } from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import type { SkillStore } from '../storage/skill-store.js'

export type ReferenceSource = { scope: string; dataClass: DataClass } & (
  | { surface: 'memory'; fact: string; opaqueId: string; revision: number; signature: string }
  | { surface: 'checkpoint'; id: string; revision: number; signature: string; activeRefs: string[] }
  | { surface: 'proactive'; id: string; signature: string }
  | { surface: 'companion'; id: string; targetSkillId: string; signature: string }
  | { surface: 'graphify'; signature: string }
)

export type SourceStores = {
  grants: Pick<GrantStore, 'canDisclose' | 'policyRevision'>
  privateStore: Pick<PrivateMemoryStore, 'getByFact'>
  continuity?: Pick<ContinuityStore, 'getCheckpoint'>
  learning?: Pick<LearningStore, 'getSettings' | 'getProcedure'>
  skills?: Pick<SkillStore, 'getCompanion'>
  companionsReady?: () => boolean
}

// Ephemeral only. Restore can replace the body without changing its revision number.
export function sourceSignature(record: unknown) {
  return createHash('sha256').update(JSON.stringify(record ?? null)).digest('hex')
}

export function memorySource(item: PrivateMemoryItem, dataClass: DataClass): ReferenceSource {
  const { fact, scope, opaqueId, revision, kind, origin, body } = item
  return { surface: 'memory', scope, dataClass, fact, opaqueId, revision, signature: sourceSignature([kind, origin, body]) }
}

export function checkpointSource(record: CheckpointRecord, activeFacts?: Set<string>): ReferenceSource {
  return { surface: 'checkpoint', scope: record.scope, dataClass: 'project-fact', id: record.id,
    revision: record.revision, signature: sourceSignature(record), activeRefs: record.memoryRefs.filter(key => activeFacts?.has(key)) }
}

export function sourcesCurrent(stores: SourceStores, input: {
  worktree: string; destination: string; isApprovedLocal: boolean; nowMs?: number
}, sources: readonly ReferenceSource[]) {
  return sources.every((source) => {
    const { scope, dataClass, signature } = source
    if (!stores.grants.canDisclose({ scope, purpose: 'chat', dataClass, destination: input.destination,
      isApprovedLocal: input.isApprovedLocal, nowMs: input.nowMs })) return false
    switch (source.surface) {
      case 'memory': {
        const current = stores.privateStore.getByFact(scope, source.fact)
        return current?.revision === source.revision && current.opaqueId === source.opaqueId &&
          memorySource(current, dataClass).signature === signature
      }
      case 'checkpoint': {
        const checkpoint = stores.continuity?.getCheckpoint(scope, input.worktree, source.id)
        return !!checkpoint && sourceSignature(checkpoint) === signature &&
          source.activeRefs.every(fact => !!stores.privateStore.getByFact(scope, fact))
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
