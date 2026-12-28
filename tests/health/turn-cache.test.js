import assert from 'node:assert/strict'
import test from 'node:test'
import { createTurnReferenceCache } from '../../dist/retrieval/turn-cache.js'

test('turn cache freezes block on tool continuations and recomputes only on valid admission triggers', () => {
  const cache = createTurnReferenceCache()
  const base = {
    sessionId: 's1',
    scopeKey: 'proj-1:/repo',
    revisionVector: 'r1',
    budgetKey: 'normal:600:6',
  }

  cache.markPromptMessage('s1', 'msg-u1')
  const first = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'user' })
  assert.deepEqual(first, { mode: 'recompute', trigger: 'first_turn' })
  cache.store({ ...base, userMessageId: 'msg-u1', block: '<novera-reference>A</novera-reference>' })

  // Tool continuation on same user message must reuse byte-for-byte even if revisionVector is unchanged
  const toolCont = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'tool' })
  assert.deepEqual(toolCont, { mode: 'reuse', cachedBlock: '<novera-reference>A</novera-reference>' })

  // Hard invalidation (e.g. forget/revoke) forces recompute even mid-turn
  cache.invalidateScope('proj-1:/repo')
  const afterForget = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'tool' })
  assert.deepEqual(afterForget, { mode: 'recompute', trigger: 'hard_invalidation' })
  cache.store({ ...base, userMessageId: 'msg-u1', block: '<novera-reference>B</novera-reference>' })

  // New user turn recomputes
  cache.markPromptMessage('s1', 'msg-u2')
  const turn2 = cache.decide({ ...base, userMessageId: 'msg-u2', trailingRole: 'user' })
  assert.deepEqual(turn2, { mode: 'recompute', trigger: 'new_user_turn' })

  // Compaction forces recompute on next call
  cache.store({ ...base, userMessageId: 'msg-u2', block: '<novera-reference>C</novera-reference>' })
  cache.markCompacted('s1')
  const afterCompact = cache.decide({ ...base, userMessageId: 'msg-u2', trailingRole: 'assistant' })
  assert.deepEqual(afterCompact, { mode: 'recompute', trigger: 'post_compaction' })
})

test('an abstention survives tool and duplicate deliveries until invalidated', () => {
  const cache = createTurnReferenceCache(64)
  const turn = { sessionId: 's1', userMessageId: 'u1', scopeKey: 'project/worktree',
    budgetKey: 'local/model:normal:600', revisionVector: 'allowed' }
  cache.markPromptMessage('s1', 'u1')
  cache.store({ ...turn, block: undefined })
  assert.deepEqual(cache.decide({ ...turn, trailingRole: 'tool' }), { mode: 'reuse', cachedBlock: undefined })
  cache.markPromptMessage('s1', 'u1')
  assert.equal(cache.decide({ ...turn, trailingRole: 'user' }).mode, 'reuse')
  cache.invalidateScope(turn.scopeKey)
  assert.equal(cache.decide({ ...turn, trailingRole: 'tool' }).trigger, 'hard_invalidation')
})

test('LRU includes pending prompts and checks scope, budget and hard revisions', () => {
  const cache = createTurnReferenceCache(2)
  const turn = { sessionId: 's', scopeKey: 'project', budgetKey: 'normal', revisionVector: 'r1' }
  cache.markPromptMessage('s', 'u1')
  cache.store({ ...turn, block: 'one' })
  cache.markPromptMessage('other', 'u1')
  assert.equal(cache.decide({ ...turn, userMessageId: 'u1', trailingRole: 'tool' }).mode, 'reuse')
  cache.markPromptMessage('third', 'u1')
  assert.equal(cache.decide({ ...turn, scopeKey: 'worktree' }).trigger, 'scope_shift')
  assert.equal(cache.decide({ ...turn, budgetKey: 'small' }).trigger, 'budget_shift')
  assert.equal(cache.decide({ ...turn, revisionVector: 'r2' }).trigger, 'hard_invalidation')
  cache.markPromptMessage('s', 'u2')
  assert.equal(cache.decide({ ...turn, trailingRole: 'user' }).trigger, 'new_user_turn')
  cache.markPromptMessage('fourth', 'u1')
  cache.markPromptMessage('fifth', 'u1')
  assert.equal(cache.decide(turn).trigger, 'first_turn')
  cache.store({ ...turn, block: 'two' })
  cache.deleteSession('s')
  assert.equal(cache.decide(turn).trigger, 'first_turn')
})
