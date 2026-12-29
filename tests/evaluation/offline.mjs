import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { openStorage } from '../../dist/storage/index.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { createTurnRetriever } from '../../dist/retrieval/turn-cache.js'
import { buildSearchTerms } from '../../dist/retrieval/query.js'
import { detectLexicalMisses } from '../../dist/retrieval/ranking.js'
import { corpus, guide, now, seedCorpus } from './corpus.mjs'

// Install before opening the disposable connection to include cached statements.
function observeWrites() {
  const proto = Database.prototype
  const originals = new Map()
  let watching = false, attempts = 0
  const count = sql => {
    if (watching && !/^\s*(SELECT\b|PRAGMA\s+data_version\b)/i.test(sql)) attempts++
  }
  for (const name of ['run', 'exec', 'query', 'prepare']) {
    const original = proto[name]
    originals.set(name, original)
    proto[name] = function(sql, ...args) {
      if (name === 'run' || name === 'exec') count(sql)
      const result = original.call(this, sql, ...args)
      if (name !== 'query' && name !== 'prepare') return result
      return new Proxy(result, { get(stmt, key) {
        const method = stmt[key]
        if (typeof method !== 'function') return method
        return (...params) => {
          if (['get', 'all', 'run', 'values', 'iterate'].includes(key)) count(sql)
          return method.apply(stmt, params)
        }
      } })
    }
  }
  return {
    read(db, fn) {
      const changes = () => db.query('SELECT total_changes() AS n').get().n
      const before = changes()
      const probe = db.query('DELETE FROM retrieval_metrics RETURNING 1')
      db.exec('PRAGMA query_only=ON')
      try {
        watching = true
        const saved = attempts
        assert.throws(() => probe.all(), /readonly/i)
        assert.ok(attempts > saved)
        attempts = saved
        const value = fn()
        assert.equal(changes(), before)
        return value
      } finally {
        watching = false
        db.exec('PRAGMA query_only=OFF')
      }
    },
    count: () => attempts,
    close() { for (const [name, method] of originals) proto[name] = method },
  }
}

export function assemble(query, block, position) {
  const request = { system: [], user: [query] }
  if (block) (position === 'system' ? request.system : request.user).push(block)
  return request
}

export async function evaluate() {
  const root = mkdtempSync(join(tmpdir(), 'novera-eval-'))
  const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
  const previous = process.env[key]
  process.env[key] = root
  const writes = observeWrites()
  let storage
  try {
    storage = await openStorage()
    assert.equal(storage.finding, 'ok')
    const { db, grants, privateStore } = storage
    const scope = '11111111-1111-4111-8111-111111111111'
    const items = seedCorpus(storage, scope)
    const destination = 'fixture/remote'
    const grant = grants.create({ scope, purpose: 'chat', dataClasses: ['project-fact'], destination, historical: false }, now)
    const traceBuffer = createAdmissionTraceBuffer(storage.admission)
    const deps = { ...storage, traceBuffer, surfacePolicy: { memory: true, checkpoint: true } }
    const turns = createTurnRetriever(deps, createContextRetriever(deps).retrieveForChat)
    const base = { worktree: root, projectScope: scope, nowMs: now, destination, isApprovedLocal: false, userMessageId: 'one' }
    const report = { arms: {}, injectionPosition: {}, privacyLeaks: 0, irrelevantInjections: 0, lexicalHits: 0,
      lexicalTotal: 0, staleHits: 0, staleAfterInvalidation: 0, routineContinuations: 0, midTurnMutations: 0 }
    const labels = []
    const ask = query => writes.read(db, () => turns.retrieveForTurn(query))
    for (const arm of ['A', 'B', 'C', 'D']) {
      const totals = report.arms[arm] = { cases: 0, rendered: 0, evaluated: 0, overhead: 0, correct: 0, stale: 0 }
      for (const [i, c] of corpus.cases.entries()) {
        const expected = items.get(c.expected)
        const input = { ...base, queryText: c.query, sessionId: arm + i }
        const evaluated = arm === 'C' || arm === 'D' ? ask(input) : undefined
        const block = arm === 'B' ? guide : arm === 'D' ? evaluated : undefined
        totals.cases++
        totals.evaluated += Number(!!evaluated)
        totals.rendered += Number(!!block)
        totals.overhead += Math.ceil((block?.length ?? 0) / 4)
        totals.correct += Number(expected ? !!block?.includes(expected.body) : !block)
        if (c.cohort === 'stale' && block?.includes(corpus.memories.find(m => m.label === c.expected).previous)) totals.stale++
        for (const position of ['system', 'user_tail']) {
          const request = assemble(c.query, block, position)
          assert.equal(request.user[0], c.query)
          const actual = request.system[0] ?? request.user[1]
          assert.equal(actual, block)
          if (actual) {
            const slot = request.system.length ? 'system' : 'user_tail'
            assert.equal(slot, position)
            report.injectionPosition[slot] = (report.injectionPosition[slot] ?? 0) + 1
          }
        }
        if (arm !== 'D') continue
        const ids = block?.match(/m_[a-f0-9]{10}/g) ?? []
        const hit = !!expected && ids.includes(expected.opaqueId) && block.includes(expected.body)
        if (c.cohort === 'lexical') { report.lexicalTotal++; report.lexicalHits += Number(hit) }
        if (c.cohort === 'stale') report.staleHits += Number(hit)
        if (block && (!hit || ids.length !== 1)) report.irrelevantInjections++
        if (corpus.forbidden.some(marker => block?.includes(marker))) report.privacyLeaks++
        if (expected) {
          const candidates = privateStore.searchTermsWithScores(scope, buildSearchTerms(c.query), { limit: 10 })
            .map(row => ({ ...row, scope, scopeKind: 'project' }))
          labels.push({ query: c.query, scope, expectedFact: expected.fact, candidates })
        }
        for (let step = 0; step < 2; step++) {
          const next = ask({ ...input, trailingRole: 'tool' })
          report.routineContinuations++
          if (next !== block) report.midTurnMutations++
        }
      }
    }
    const misses = detectLexicalMisses([...items.values()], labels, now)
    for (const key of ['zeroOverlapMisses', 'thresholdMisses', 'budgetMisses']) report[key] = misses[key]
    const traces = traceBuffer.snapshotPending(scope)
    assert.equal(traces.length, 64)
    assert.ok(traces.every(t => t.injectionPosition === 'system' && !['error', 'skipped_slow'].includes(t.outcome)))
    const invalidation = { ...base, sessionId: 'revoke', queryText: corpus.cases[0].query }
    assert.ok(ask(invalidation))
    assert.ok(grants.revoke(scope, grant.id, now))
    if (ask({ ...invalidation, trailingRole: 'tool' })) report.staleAfterInvalidation++
    report.hotPathDbWrites = writes.count()
    return report
  } finally {
    writes.close()
    storage?.close()
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(root, { recursive: true, force: true })
  }
}
