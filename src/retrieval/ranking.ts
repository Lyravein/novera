import type { PrivateMemoryItem } from '../storage/private-memory.js'
import { GLOBAL_SCOPE } from '../storage/scope.js'
import { buildSearchTerms, renderReferenceBlock, type FormatReferenceOptions } from './query.js'

export const MIN_RELEVANCE_SCORE = 0.42

export type CandidateInput = {
  scopeKind: 'project' | 'global'
  scope: string
  item: PrivateMemoryItem
  rankIndex?: number
  bm25Score?: number
}

export type RankedCandidate = CandidateInput & {
  score: number
}

const DAY_MS = 24 * 60 * 60 * 1000

function kindWeight(kind: PrivateMemoryItem['kind']): number {
  if (kind === 'decision' || kind === 'procedure') return 1.0
  if (kind === 'preference' || kind === 'fact') return 0.85
  return 0.7
}

export type RankingEvaluationResult = {
  selected: RankedCandidate[]
  rejected: Array<{
    candidate: CandidateInput
    reason: 'filtered_coverage' | 'filtered_threshold' | 'filtered_duplicate'
    score: number
  }>
}

function countHits(item: PrivateMemoryItem, terms: readonly string[]): number {
  const tokens = new Set(item.body.toLowerCase().match(/[a-z0-9_-]{2,32}/g) ?? [])
  return terms.filter((term) => tokens.has(term)).length
}

export function evaluateMemoryCandidates(
  candidates: readonly CandidateInput[],
  queryTerms: readonly string[],
  nowMs = Date.now(),
): RankingEvaluationResult {
  const uniqueTerms = [...new Set(queryTerms.map((term) => term.toLowerCase()))]
  const scored: RankedCandidate[] = []
  const rejected: RankingEvaluationResult['rejected'] = []
  const maxima = new Map<string, number>()
  for (const { scope, bm25Score } of candidates) {
    if (bm25Score !== undefined && bm25Score > (maxima.get(scope) ?? 0)) maxima.set(scope, bm25Score)
  }

  for (const [idx, entry] of candidates.entries()) {
    const hits = countHits(entry.item, uniqueTerms)
    if (hits === 0) {
      rejected.push({ candidate: entry, reason: 'filtered_coverage', score: 0 })
      continue
    }
    const overlapScore = hits / uniqueTerms.length
    const max = maxima.get(entry.scope) ?? 0
    const bm25Score = entry.bm25Score === undefined
      ? 1 / (1 + (entry.rankIndex ?? idx) * 0.35)
      : max > 0 ? Math.max(0, entry.bm25Score) / max : 0
    const scopeBase = entry.scopeKind === 'project' ? 1.0 : 0.75
    const preferred = (entry.item.epistemicClass ?? '') === 'user_asserted' ||
      ((entry.item.status ?? 'active') === 'active' &&
        (entry.item.status !== undefined || entry.item.epistemicClass !== undefined) &&
        entry.item.origin === 'explicit-user')
    const scopeOriginScore = Math.min(1.0, scopeBase + (preferred ? 0.1 : 0))
    const kScore = kindWeight(entry.item.kind)
    const ageDays = entry.item.updatedAt > 0 ? Math.max(0, (nowMs - entry.item.updatedAt) / DAY_MS) : 30
    const recencyScore = entry.item.updatedAt > 0 ? Math.max(0.2, 1 - ageDays / 180) : 0.6

    const score =
      bm25Score * 0.4 +
      overlapScore * 0.3 +
      scopeOriginScore * 0.12 +
      kScore * 0.08 +
      recencyScore * 0.1

    if (uniqueTerms.length >= 2 && hits < 2 && overlapScore < 0.34) {
      rejected.push({ candidate: entry, reason: 'filtered_coverage', score })
      continue
    }
    if (score < MIN_RELEVANCE_SCORE) {
      rejected.push({ candidate: entry, reason: 'filtered_threshold', score })
      continue
    }
    scored.push({ ...entry, score })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.item.opaqueId < b.item.opaqueId) return -1
    if (a.item.opaqueId > b.item.opaqueId) return 1
    return b.item.id - a.item.id
  })

  const seenBodies = new Set<string>()
  const selected: RankedCandidate[] = []
  for (const candidate of scored) {
    const key = candidate.item.body.trim().toLowerCase()
    if (seenBodies.has(key)) {
      rejected.push({ candidate, reason: 'filtered_duplicate', score: candidate.score })
      continue
    }
    seenBodies.add(key)
    selected.push(candidate)
  }
  return { selected, rejected }
}

export function rankMemoryCandidates(
  candidates: readonly CandidateInput[],
  queryTerms: readonly string[],
  nowMs?: number,
): RankedCandidate[] {
  return evaluateMemoryCandidates(candidates, queryTerms, nowMs).selected
}

type LexicalFixture = FormatReferenceOptions & {
  query: string
  expectedFact: string
  scope?: string
  candidates?: readonly CandidateInput[]
}

/** Evaluate each label against the corpus even when the supplied FTS shortlist is empty. */
export function detectLexicalMisses(
  corpus: readonly PrivateMemoryItem[],
  fixtures: readonly LexicalFixture[],
  nowMs = Date.now(),
) {
  let zeroOverlapMisses = 0
  let thresholdMisses = 0
  let budgetMisses = 0
  const missedFacts: string[] = []
  for (const fixture of fixtures) {
    const expected = corpus.find((item) => item.fact === fixture.expectedFact &&
      (fixture.scope === undefined || item.scope === fixture.scope))
    const terms = buildSearchTerms(fixture.query)
    if (!expected || !countHits(expected, terms)) {
      zeroOverlapMisses++
    } else {
      const candidates = fixture.candidates ?? corpus
        .filter((item) => item.scope === expected.scope || item.scope === GLOBAL_SCOPE)
        .map((item) => ({ item, hits: countHits(item, terms) }))
        .filter(({ hits }) => hits > 0)
        .sort((a, b) => b.hits - a.hits || b.item.id - a.item.id)
        .map(({ item }): CandidateInput => ({
          scopeKind: item.scope === GLOBAL_SCOPE ? 'global' : 'project', scope: item.scope, item,
        }))
      const ranked = rankMemoryCandidates(candidates, terms, nowMs)
      const matches = (item: PrivateMemoryItem) => item.scope === expected.scope && item.fact === expected.fact
        && item.revision === expected.revision
      if (!ranked.some(({ item }) => matches(item))) {
        thresholdMisses++
      } else {
        const { rendered } = renderReferenceBlock(
          ranked.map(({ scopeKind, item }) => ({ scopeKind, ...item })), fixture,
        )
        if (rendered.some(matches)) continue
        budgetMisses++
      }
    }
    missedFacts.push(fixture.expectedFact)
  }
  const total = fixtures.length
  return { total, zeroOverlapMisses, thresholdMisses, budgetMisses, missRate: total ? missedFacts.length / total : 0, missedFacts }
}
