import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import { buildDashboardStats } from '../../dist/diagnostics/report.js'
import { inspectGraphifyStatus, queryGraphifySummary } from '../../dist/integrations/graphify.js'
import { buildSearchTerms } from '../../dist/retrieval/query.js'
import { rankMemoryCandidates } from '../../dist/retrieval/ranking.js'

test('bidirectional Indonesian-English expansion and weighted ranking suppress irrelevant noise', () => {
  const idTerms = buildSearchTerms('Bagaimana arsitektur modular dan keamanan basis data?')
  assert.ok(idTerms.includes('architecture'))
  assert.ok(idTerms.includes('modular'))
  assert.ok(idTerms.includes('security'))
  assert.ok(idTerms.includes('database'))

  const enTerms = buildSearchTerms('Check architecture and security migration')
  assert.ok(enTerms.includes('arsitektur'))
  assert.ok(enTerms.includes('keamanan'))
  assert.ok(enTerms.includes('migrasi'))

  const nowMs = 1_750_000_000_000
  const ranked = rankMemoryCandidates(
    [
      {
        scopeKind: 'global',
        scope: 'global',
        item: {
          id: 1,
          scope: 'global',
          fact: 'f1',
          revision: 1,
          body: 'Unrelated banana smoothie recipe',
          kind: 'note',
          origin: 'explicit-user',
          createdAt: nowMs - 10_000,
          updatedAt: nowMs - 10_000,
        },
      },
      {
        scopeKind: 'project',
        scope: '11111111-1111-4111-8111-111111111111',
        item: {
          id: 2,
          scope: '11111111-1111-4111-8111-111111111111',
          fact: 'f2',
          revision: 1,
          body: 'Use modular architecture with explicit module boundaries',
          kind: 'decision',
          origin: 'explicit-user',
          createdAt: nowMs - 1000,
          updatedAt: nowMs - 1000,
        },
      },
    ],
    idTerms,
    nowMs,
  )
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].item.id, 2)
})

test('Graphify integration degrades gracefully when absent and filters secrets when present', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-graphify-'))
  try {
    const missing = inspectGraphifyStatus(dir)
    assert.equal(missing.available, false)
    assert.equal(missing.reason, 'not_present')
    assert.deepEqual(queryGraphifySummary(dir, ['auth'], 300), [])

    mkdirSync(join(dir, 'graphify-out'))
    writeFileSync(
      join(dir, 'graphify-out', 'graph.json'),
      JSON.stringify({
        nodes: [
          { id: 'auth_router', label: 'AuthRouter', community: 'auth' },
          { id: 'token_verifier', label: 'TokenVerifier', community: 'auth' },
          { id: 'bad_node', label: 'API_KEY=CANARY_GRAPHIFY_SECRET', community: 'auth' },
        ],
        links: [
          { source: 'auth_router', target: 'token_verifier' },
          { source: 'auth_router', target: 'bad_node' },
        ],
      }),
    )

    const ready = inspectGraphifyStatus(dir)
    assert.equal(ready.available, true)
    assert.equal(ready.nodeCount, 2)
    assert.equal(ready.edgeCount, 1)

    const lines = queryGraphifySummary(dir, ['authrouter', 'tokenverifier'], 280)
    assert.ok(lines.length >= 1)
    assert.ok(lines[0].includes('[graphify/module]'))
    assert.ok(!lines.join('\n').includes('CANARY_GRAPHIFY_SECRET'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('platform matrix and sanitized Doctor report omit memory bodies and absolute paths', () => {
  const matrix = getPlatformMatrix('linux', 'x64')
  assert.equal(matrix.currentTarget, 'linux-x64')
  assert.equal(matrix.supportLevel, 'verified')

  const winMatrix = getPlatformMatrix('win32', 'x64')
  assert.equal(winMatrix.supportLevel, 'unverified')
  assert.equal(winMatrix.localIpcSupported, true)

  const stats = buildDashboardStats({
    scope: '11111111-1111-4111-8111-111111111111',
    worktree: '/secret/workspace/path',
    privateStore: { list: () => ({ items: [], total: 3 }) },
    grants: { listActive: () => [] },
  })
  assert.ok(!stats.reportText.includes('/secret/workspace/path'))
  assert.ok(stats.reportText.includes('Memories: 3'))
})

test('rankMemoryCandidates respects per-scope rankIndex without double-penalizing global memories', () => {
  const nowMs = 1_750_000_000_000
  const ranked = rankMemoryCandidates(
    [
      {
        scopeKind: 'project',
        scope: '11111111-1111-4111-8111-111111111111',
        rankIndex: 0,
        item: {
          id: 1,
          scope: '11111111-1111-4111-8111-111111111111',
          fact: 'p1',
          revision: 1,
          body: 'Alpha',
          kind: 'note',
          origin: 'verified-project',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      },
      {
        scopeKind: 'project',
        scope: '11111111-1111-4111-8111-111111111111',
        rankIndex: 1,
        item: {
          id: 2,
          scope: '11111111-1111-4111-8111-111111111111',
          fact: 'p2',
          revision: 1,
          body: 'Beta',
          kind: 'note',
          origin: 'verified-project',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      },
      {
        scopeKind: 'global',
        scope: 'global',
        rankIndex: 0,
        item: {
          id: 3,
          scope: 'global',
          fact: 'g1',
          revision: 1,
          body: 'Use modular architecture across repos',
          kind: 'decision',
          origin: 'explicit-user',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      },
    ],
    ['modular', 'architecture'],
    nowMs,
  )
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].item.id, 3)
  // With rankIndex=0, bm25Score is 1.0 (0.4), overlapScore is 1.0 (0.3), scopeOriginScore is 0.85 (0.102), kind is 1.0 (0.08), recency is 1.0 (0.1) -> ~0.982
  assert.ok(ranked[0].score > 0.95, `Expected score > 0.95, got ${ranked[0].score}`)
})

test('Graphify caches invalid graph.json and uses continue when a candidate line exceeds maxChars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-graphify-edge-'))
  try {
    mkdirSync(join(dir, 'graphify-out'))
    const graphPath = join(dir, 'graphify-out', 'graph.json')
    writeFileSync(graphPath, '{invalid json')
    const first = inspectGraphifyStatus(dir)
    const second = inspectGraphifyStatus(dir)
    assert.equal(first.reason, 'invalid')
    assert.equal(second.reason, 'invalid')

    writeFileSync(
      graphPath,
      JSON.stringify({
        nodes: [
          { id: 'n_long', label: 'AuthServiceWithVeryLongModuleNameAndExtraContextThatExceedsLimit', community: 'auth' },
          { id: 'n_short', label: 'AuthOk', community: 'auth' },
        ],
        links: [],
      }),
    )
    const lines = queryGraphifySummary(dir, ['auth'], 32)
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes('AuthOk'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
