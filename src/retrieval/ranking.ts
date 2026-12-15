import type { PrivateMemoryItem } from '../storage/private-memory.js'

export const MIN_RELEVANCE_SCORE = 0.22

export type CandidateInput = {
  scopeKind: 'project' | 'global'
  scope: string
  item: PrivateMemoryItem
  rankIndex?: number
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

/**
 * Deterministically rank FTS5 shortlist candidates by BM25 position, query-term overlap,
 * scope/origin fit, kind importance, and recency, filtering out weak or duplicate matches.
 */
export function rankMemoryCandidates(
  candidates: ReadonlyArray<CandidateInput>,
  queryTerms: readonly string[],
  nowMs = Date.now(),
): RankedCandidate[] {
  if (candidates.length === 0 || queryTerms.length === 0) return []
  const uniqueTerms = [...new Set(queryTerms.map((t) => t.toLowerCase()))]
  const scored: RankedCandidate[] = []

  for (let idx = 0; idx < candidates.length; idx++) {
    const entry = candidates[idx]
    const lowerBody = entry.item.body.toLowerCase()
    const bodyTokens = new Set(lowerBody.match(/[a-z0-9_-]{2,32}/g) ?? [])

    let hits = 0
    for (const term of uniqueTerms) {
      if (bodyTokens.has(term)) hits++
    }
    const overlapScore = hits / uniqueTerms.length
    if (overlapScore === 0) continue

    const pos = entry.rankIndex ?? idx
    const bm25Score = 1 / (1 + pos * 0.35)
    const scopeBase = entry.scopeKind === 'project' ? 1.0 : 0.75
    const scopeOriginScore = Math.min(1.0, scopeBase + (entry.item.origin === 'explicit-user' ? 0.1 : 0))
    const kScore = kindWeight(entry.item.kind)
    const ageDays = entry.item.updatedAt > 0 ? Math.max(0, (nowMs - entry.item.updatedAt) / DAY_MS) : 30
    const recencyScore = entry.item.updatedAt > 0 ? Math.max(0.2, 1 - ageDays / 180) : 0.6

    const score =
      bm25Score * 0.4 +
      overlapScore * 0.3 +
      scopeOriginScore * 0.12 +
      kScore * 0.08 +
      recencyScore * 0.1

    if (score < MIN_RELEVANCE_SCORE) continue
    scored.push({ ...entry, score })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return b.item.id - a.item.id
  })

  const seenBodies = new Set<string>()
  const deduped: RankedCandidate[] = []
  for (const item of scored) {
    const key = item.item.body.trim().toLowerCase()
    if (seenBodies.has(key)) continue
    seenBodies.add(key)
    deduped.push(item)
  }
  return deduped
}
