import { randomUUID } from 'node:crypto'
import { sessionDigest } from '../../dist/storage/admission-types.js'

export function admissionEvent(scope, item, sessionId = 'test-session') {
  return {
    id: randomUUID(), scope, sessionHash: sessionDigest(scope, sessionId), turnId: randomUUID(),
    triggerKind: 'first_turn', outcome: item ? 'injected' : 'abstained', abstainReason: item ? null : 'no_candidates',
    queryTermCount: 2, candidateCount: Number(!!item), selectedCount: Number(!!item), estimatedTokens: item ? 30 : 0,
    budgetTokens: 600, latencyMs: 1, injectionPosition: 'system', createdAt: Date.now(),
    items: item ? [{ sourceScope: item.scope, opaqueId: item.opaqueId, surface: 'memory', decision: 'injected', score: 0.8, rankPos: 1 }] : [],
  }
}
