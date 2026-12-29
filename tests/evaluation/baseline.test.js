import assert from 'node:assert/strict'
import test from 'node:test'
import { computeContextBudget } from '../../dist/retrieval/budget.js'
import { buildSearchTerms, formatReferenceBlock } from '../../dist/retrieval/query.js'
import { deriveOpaqueMemoryId } from '../../dist/storage/opaque-id.js'
import { rankMemoryCandidates } from '../../dist/retrieval/ranking.js'
import { validateMemoryBody } from '../../dist/privacy/filter.js'

const SCOPE = '11111111-1111-4111-8111-111111111111'
const NOW = 1_750_000_000_000

const CORPUS = [
  {
    id: 1,
    scope: SCOPE,
    fact: 'runner',
    revision: 2,
    body: 'runner: pytest',
    kind: 'fact',
    origin: 'verified-project',
    createdAt: NOW - 10_000,
    updatedAt: NOW - 10_000,
  },
  {
    id: 2,
    scope: SCOPE,
    fact: 'mem:arch',
    revision: 1,
    body: 'Use modular architecture with explicit storage boundaries',
    kind: 'decision',
    origin: 'explicit-user',
    createdAt: NOW - 20_000,
    updatedAt: NOW - 20_000,
  },
  {
    id: 3,
    scope: SCOPE,
    fact: 'mem:sec',
    revision: 1,
    body: 'Keep database migrations monotonic and filter secrets before SQLite writes',
    kind: 'decision',
    origin: 'explicit-user',
    createdAt: NOW - 30_000,
    updatedAt: NOW - 30_000,
  },
  {
    id: 4,
    scope: SCOPE,
    fact: 'mem:backup',
    revision: 1,
    body: 'Use ZIP backup and restore with pre-restore snapshots',
    kind: 'procedure',
    origin: 'explicit-user',
    createdAt: NOW - 40_000,
    updatedAt: NOW - 40_000,
  },
]

const SCENARIOS = [
  { query: 'Bagaimana arsitektur modular di proyek ini?', expectMatch: true, expectedFact: 'mem:arch' },
  { query: 'How should we run pengujian unit tests?', expectMatch: true, expectedFact: 'runner' },
  { query: 'Check keamanan migrasi basis data SQLite', expectMatch: true, expectedFact: 'mem:sec' },
  { query: 'Buat cadangan ZIP sebelum pulihkan database', expectMatch: true, expectedFact: 'mem:backup' },
  { query: 'Write a poem about yellow bananas and clouds', expectMatch: false },
  { query: 'What is the capital city of Mars?', expectMatch: false },
  { query: 'Explain quantum entanglement in 2 sentences', expectMatch: false },
]

test('baseline vs Novera multilingual retrieval and irrelevant-injection evaluation', () => {
  let baselineHits = 0
  let noveraHits = 0
  let noveraIrrelevant = 0
  let noveraTokens = 0

  for (const scenario of SCENARIOS) {
    // No-memory baseline has 0 hits and 0 extra tokens.
    const terms = buildSearchTerms(scenario.query)
    const shortlist = CORPUS.map((item) => {
      const tokens = new Set(item.body.toLowerCase().match(/[a-z0-9_-]{2,32}/g) ?? [])
      const hits = terms.filter((t) => tokens.has(t)).length
      return { scopeKind: 'project', scope: SCOPE, item, hits }
    })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .map(({ scopeKind, scope, item }) => ({ scopeKind, scope, item }))

    const ranked = rankMemoryCandidates(shortlist, terms, NOW)
    const budget = computeContextBudget({ contextLimit: 32_000, outputLimit: 4096, mode: 'normal' })
    const block = formatReferenceBlock(
      ranked.map(({ scopeKind, item }) => ({
        scopeKind, kind: item.kind, body: item.body,
        opaqueId: deriveOpaqueMemoryId(item.scope, item.fact, item.revision),
      })),
      { maxChars: budget.maxChars, maxItems: budget.maxItems },
    )

    if (scenario.expectMatch) {
      assert.ok(ranked.length >= 1 && ranked[0].item.fact === scenario.expectedFact, scenario.query)
      const hit = ranked[0].item
      assert.ok(block.includes('#' + deriveOpaqueMemoryId(SCOPE, hit.fact, hit.revision) + ']'))
      noveraHits++
      noveraTokens += Math.ceil(block.length / 4)
    } else {
      if (block) noveraIrrelevant++
      assert.equal(block, undefined, `Unexpected injection for: ${scenario.query}`)
    }
  }

  // Verify secret canary rejection in evaluation
  assert.equal(validateMemoryBody('API_KEY=CANARY_EVAL_SECRET').ok, false)

  console.log(
    JSON.stringify({
      evaluation: 'novera-vs-baseline',
      baselineRecall: `${baselineHits}/4`,
      noveraRecall: `${noveraHits}/4`,
      irrelevantInjections: noveraIrrelevant,
      totalEstimatedTokens: noveraTokens,
      offlineExtraModelCalls: 0,
    }),
  )
  assert.equal(noveraHits, 4)
  assert.equal(noveraIrrelevant, 0)
})

test('long requests retain their objective without matching the auxiliary verb is', () => {
  const terms = buildSearchTerms('Read tasks.txt, then read the file it names in a separate call. Give the required audit journal tag.')
  assert.ok(terms.includes('journal') && terms.includes('audit'))
  assert.ok(!buildSearchTerms('Which prefix is required for release bundles?').includes('is'))
  assert.ok(terms.length <= 12)
})
