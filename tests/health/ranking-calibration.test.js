import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { buildSearchTerms, formatReferenceBlock } from '../../dist/retrieval/query.js'
import {
  detectLexicalMisses,
  evaluateMemoryCandidates,
  MIN_RELEVANCE_SCORE,
  rankMemoryCandidates,
} from '../../dist/retrieval/ranking.js'

const SCOPE = '11111111-1111-4111-8111-111111111111'
const NOW = 1_750_000_000_000

function makeItem(id, fact, kind, body, updatedAt = NOW) {
  return {
    id,
    opaqueId: `m_${String(id).padStart(10, '0')}`,
    scope: SCOPE,
    fact,
    revision: 1,
    body,
    kind,
    origin: 'explicit-user',
    createdAt: updatedAt,
    updatedAt,
  }
}

test('normalized BM25 and coverage floor reject single-token distractors on multi-term queries', () => {
  const distractor = makeItem(1, 'mem:d1', 'note', 'Always keep database logs tidy')
  const relevant = makeItem(2, 'mem:r1', 'decision', 'Keep database migrations monotonic and filter secrets before SQLite writes')

  const result = evaluateMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: distractor, bm25Score: 1.2 },
      { scopeKind: 'project', scope: SCOPE, item: relevant, bm25Score: 4.8 },
    ],
    ['database', 'migrations', 'sqlite', 'secrets'],
    NOW,
  )

  assert.equal(result.selected.length, 1)
  assert.equal(result.selected[0].item.fact, 'mem:r1')
  assert.ok(result.selected[0].score >= MIN_RELEVANCE_SCORE)
  assert.equal(result.rejected[0].reason, 'filtered_coverage')
})

test('normalized BM25 remains invariant when raw BM25 magnitudes shift from cross-scope IDF', () => {
  const itemA = makeItem(10, 'mem:a', 'decision', 'Use bun test runner with strict coverage')
  const itemB = makeItem(11, 'mem:b', 'note', 'Note about runner scripts')

  const highIdf = rankMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: itemA, bm25Score: 8.0 },
      { scopeKind: 'project', scope: SCOPE, item: itemB, bm25Score: 2.0 },
    ],
    ['bun', 'test', 'runner'],
    NOW,
  )
  const skewedIdf = rankMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: itemA, bm25Score: 0.8 },
      { scopeKind: 'project', scope: SCOPE, item: itemB, bm25Score: 0.2 },
    ],
    ['bun', 'test', 'runner'],
    NOW,
  )

  assert.equal(highIdf[0].item.fact, 'mem:a')
  assert.equal(skewedIdf[0].item.fact, 'mem:a')
  assert.equal(Number(highIdf[0].score.toFixed(4)), Number(skewedIdf[0].score.toFixed(4)))
})

test('formatReferenceBlock uses canonical kind+opaqueId sort and skips oversized items without mid-instruction truncation', () => {
  const items = [
    { scopeKind: 'project', kind: 'note', opaqueId: 'm_0000000002', body: 'Small note item' },
    { scopeKind: 'project', kind: 'decision', opaqueId: 'm_0000000009', body: 'Use modular boundaries' },
    { scopeKind: 'project', kind: 'procedure', opaqueId: 'm_0000000003', body: 'X'.repeat(300) },
  ]
  const options = { maxChars: 275, maxItems: 6 }
  const block = formatReferenceBlock(items, options)
  assert.equal(formatReferenceBlock(items.toReversed(), options), block)

  assert.ok(block)
  assert.ok(!block.includes('XXX'))
  assert.ok(block.includes('[project/decision#m_0000000009]'))
  assert.ok(block.includes('[project/note#m_0000000002]'))
  assert.ok(block.indexOf('[project/decision#m_0000000009]') < block.indexOf('[project/note#m_0000000002]'))
})

test('detectLexicalMisses surfaces zero-overlap synonym misses on labeled fixtures', () => {
  const corpus = [makeItem(1, 'mem:pkg', 'fact', 'package manager is bun')]
  const report = detectLexicalMisses(corpus, [
    { query: 'what tool installs dependencies here', expectedFact: 'mem:pkg' },
    { query: 'which package manager do we use', expectedFact: 'mem:pkg' },
  ])
  assert.equal(report.total, 2)
  assert.equal(report.zeroOverlapMisses, 1)
  assert.deepEqual(report.missedFacts, ['mem:pkg'])
})

test('English and Indonesian aliases keep relevant tied results stable under an item cap', () => {
  const candidates = [
    makeItem(2, 'mem:a', 'note', 'Modular architecture in services'),
    makeItem(1, 'mem:b', 'note', 'Modular architecture in packages'),
    makeItem(3, 'mem:c', 'decision', 'Architecture modular guide'),
  ].map((item) => ({ scopeKind: 'project', scope: SCOPE, item, bm25Score: item.kind === 'decision' ? 0.4 : 1 }))
  for (const query of ['Bagaimana arsitektur modular?', 'Which modular architecture?']) {
    const render = (input) => {
      const ranked = rankMemoryCandidates(input, buildSearchTerms(query), NOW)
      return formatReferenceBlock(ranked.map(({ scopeKind, item }) => ({ scopeKind, ...item })), { maxItems: 1 })
    }
    const block = render(candidates)
    assert.ok(block.includes('in packages'))
    assert.ok(!block.includes('guide'))
    assert.equal(render(candidates.toReversed()), block)
  }
})

test('real FTS5 retains the scoped target after 500 foreign rows shift IDF', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const sql of MIGRATIONS) db.exec(sql)
  const store = createPrivateStore({
    query: (sql) => db.prepare(sql),
    run: (sql, args) => db.prepare(sql).run(...args),
  })
  const other = '22222222-2222-4222-8222-222222222222'
  const terms = ['database', 'migrations']
  const target = store.remember(SCOPE, { kind: 'decision', body: 'Use database migrations' }, NOW)
  const old = store.remember(SCOPE, { kind: 'note', body: 'Archived database migrations' }, NOW)
  store.edit(SCOPE, old.fact, 'Unrelated', NOW, { redactPrevious: false })
  store.remember(SCOPE, { kind: 'note', body: 'Regular database checks' }, NOW)
  const selected = () => {
    const rows = store.searchTermsWithScores(SCOPE, terms, { limit: 20 })
    assert.equal(rows.length, 2)
    assert.ok(rows[0].bm25Score >= rows[1].bm25Score && rows[1].bm25Score > 0)
    assert.deepEqual(store.searchTerms(SCOPE, terms, { limit: 1 }), [rows[0].item])
    return evaluateMemoryCandidates(
      rows.map((row) => ({ ...row, scope: SCOPE, scopeKind: 'project' })), terms, NOW,
    ).selected.map((row) => row.item.opaqueId)
  }
  assert.ok(selected().includes(target.opaqueId))
  for (let i = 0; i < 500; i++) store.remember(other, { kind: 'note', body: 'database archive ' + i }, NOW)
  assert.ok(selected().includes(target.opaqueId))
})

test('each scope normalizes separately and a scored zero never gets a positional boost', () => {
  const item = makeItem(1, 'mem:a', 'note', 'audit journal', 1)
  const project = { scopeKind: 'project', scope: SCOPE, item, bm25Score: 0.01 }
  const global = { scopeKind: 'global', scope: 'global', item: makeItem(2, 'mem:b', 'note', 'journal tag'), bm25Score: 1 }
  const terms = ['audit', 'journal', 'tag', 'entries']
  const rows = rankMemoryCandidates([global, project], terms, NOW)
  assert.equal(rows.length, 2)
  assert.equal(rows.find((row) => row.item === item).score, rankMemoryCandidates([project], terms, NOW)[0].score)
  const result = evaluateMemoryCandidates([{ ...project, bm25Score: 0 }], terms, NOW)
  assert.equal(result.selected.length, 0)
  assert.equal(result.rejected[0].reason, 'filtered_threshold')
  assert.ok(Number.isFinite(result.rejected[0].score))
  const duplicate = { ...project, item: makeItem(3, 'mem:c', 'note', 'Audit journal') }
  assert.equal(evaluateMemoryCandidates([duplicate, project], terms, NOW).rejected[0].reason, 'filtered_duplicate')
  assert.deepEqual(rankMemoryCandidates([project], ['unrelated'], NOW), [])
})

test('grant checks precede deduplication, and only fully rendered memories count', () => {
  const duplicate = makeItem(1, 'mem:a', 'decision', 'Choose violet icons')
  const permitted = { ...makeItem(2, 'mem:b', 'preference', duplicate.body), scope: 'global' }
  const oversized = makeItem(3, 'mem:c', 'preference', 'Violet icons ' + 'x'.repeat(500))
  const samples = []
  const retriever = createContextRetriever({
    privateStore: {
      scopeRevision: () => 'one',
      searchTermsWithScores: (scope) => (scope === SCOPE ? [duplicate, oversized] : [permitted])
        .map((item) => ({ item, bm25Score: 1 })),
    },
    grants: { policyRevision: () => 'one', canDisclose: ({ scope, dataClass }) =>
      scope !== SCOPE || dataClass === 'user-preference' },
    metricsBuffer: { push: (sample) => samples.push(sample) },
  })
  const block = retriever.retrieveForChat({ projectScope: SCOPE, queryText: 'violet icons', destination: 'local/model',
    isApprovedLocal: true, modelLimits: { context: 1024 }, nowMs: NOW })
  assert.ok(block.includes('[global/preference#' + permitted.opaqueId + '] Choose violet icons'))
  assert.ok(!block.includes(duplicate.opaqueId))
  assert.ok(!block.includes(oversized.opaqueId))
  assert.equal(samples[0].itemCount, 1)
})

test('labeled misses separate coverage and score failures from budget exclusions and absent FTS hits', () => {
  const item = makeItem(1, 'mem:a', 'note', 'Audit journal')
  const expectedFact = item.fact
  const query = 'audit journal'
  const report = detectLexicalMisses([item], [
    { query: 'coastal tides', expectedFact, candidates: [] },
    { query: 'audit output bundles', expectedFact },
    { query, expectedFact, candidates: [] },
    { query, expectedFact, maxChars: 150 },
    { query, expectedFact },
  ])
  assert.equal(report.zeroOverlapMisses, 1)
  assert.equal(report.thresholdMisses, 2)
  assert.equal(report.budgetMisses, 1)
  assert.equal(report.missRate, 4 / 5)
})
