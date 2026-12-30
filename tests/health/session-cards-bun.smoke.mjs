import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { buildDeterministicSessionCard, SESSION_CARD_TTL_MS } from '../../dist/continuity/session-cards.js'
const db = new Database(':memory:')
try {
  db.exec('PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) db.exec(sql)
  const scope = randomUUID()
  const continuity = createContinuityStore(db)
  const owner = createPrivateStore(db)
  const now = Date.now()
  const decision = owner.remember(scope, { kind: 'decision', body: 'Use cedar architecture' })
  const revision = owner.scopeRevision(scope)
  const card = continuity.upsertCheckpoint({ scope, worktree: '/synthetic/worktree', sessionId: 'prior',
    ...buildDeterministicSessionCard({ status: 'completed', toolSignals: ['test-run:runner:pytest'],
      failedSignals: [], memoryRefs: [decision.fact], decisionSummaries: [decision.body], nowMs: now }) }, now)
  assert.equal(owner.scopeRevision(scope), revision)
  assert.equal(continuity.searchSessionCards(scope, '/synthetic/worktree', ['pytest'], { excludeSessionId: 'current', limit: 5, nowMs: now }).length, 1)
  assert.equal(continuity.searchSessionCards(scope, '/synthetic/worktree', ['pytest'], { limit: 5, nowMs: now + SESSION_CARD_TTL_MS }).length, 0)
  owner.forget(scope, decision.fact)
  assert.equal(continuity.getCheckpoint(scope, '/synthetic/worktree', card.id), undefined)
  assert.equal(db.query('SELECT count(*) AS n FROM checkpoints_fts').get().n, 0)
  assert.equal(db.query('PRAGMA foreign_key_check').all().length, 0)
  console.log('PASS: Session Card FTS, scope isolation, expiry, unchanged memory revision and forget cleanup')
} finally { db.close() }
