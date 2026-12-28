import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateMemoryBody } from '../privacy/filter.js'

export type GraphifyStatus = {
  available: boolean
  reason: 'ready' | 'not_present' | 'invalid'
  nodeCount: number
  edgeCount: number
  communityCount: number
}

type IndexedNode = {
  id: string
  label: string
  community?: string
  neighbors: string[]
}

type CachedGraph = {
  revision: string
  status: GraphifyStatus
  nodes: IndexedNode[]
}

const MAX_GRAPH_BYTES = 4 * 1024 * 1024
const cache = new Map<string, CachedGraph>()

function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!trimmed) return undefined
  const checked = validateMemoryBody(trimmed)
  return checked.ok ? checked.body : undefined
}

function loadGraph(worktree: string): CachedGraph | undefined {
  const graphFile = join(worktree, 'graphify-out', 'graph.json')
  if (!existsSync(graphFile)) {
    cache.delete(graphFile)
    return undefined
  }
  let stat: ReturnType<typeof lstatSync>
  try {
    if (lstatSync(join(worktree, 'graphify-out')).isSymbolicLink()) return undefined
    stat = lstatSync(graphFile)
  } catch {
    return undefined
  }
  const revision = [stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(':')
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GRAPH_BYTES) {
    const invalidEntry: CachedGraph = {
      revision,
      status: { available: false, reason: 'invalid', nodeCount: 0, edgeCount: 0, communityCount: 0 },
      nodes: [],
    }
    cache.set(graphFile, invalidEntry)
    return invalidEntry
  }
  const hit = cache.get(graphFile)
  if (hit && hit.revision === revision) {
    return hit
  }

  try {
    const parsed = JSON.parse(readFileSync(graphFile, 'utf8')) as {
      nodes?: unknown
      links?: unknown
      edges?: unknown
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
      throw new Error('Invalid graph.json')
    }

    const labelById = new Map<string, string>()
    const rawNodes: Array<{ id: string; label: string; community?: string }> = []
    const communities = new Set<string>()

    for (const rawNode of parsed.nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue
      const rec = rawNode as { id?: unknown; label?: unknown; name?: unknown; community?: unknown }
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      const label = sanitizeLabel(rec.label ?? rec.name ?? id)
      if (!id || !label) continue
      const comm = sanitizeLabel(rec.community)
      if (comm) communities.add(comm)
      labelById.set(id, label)
      rawNodes.push({ id, label, community: comm })
    }

    const adj = new Map<string, Set<string>>()
    const rawEdges = Array.isArray(parsed.links)
      ? parsed.links
      : Array.isArray(parsed.edges)
        ? parsed.edges
        : []
    let edgeCount = 0
    for (const rawEdge of rawEdges) {
      if (!rawEdge || typeof rawEdge !== 'object') continue
      const e = rawEdge as { source?: unknown; target?: unknown }
      const s = typeof e.source === 'string' ? e.source.trim() : ''
      const t = typeof e.target === 'string' ? e.target.trim() : ''
      const sLabel = labelById.get(s)
      const tLabel = labelById.get(t)
      if (!sLabel || !tLabel || s === t) continue
      edgeCount++
      if (!adj.has(s)) adj.set(s, new Set())
      if (!adj.has(t)) adj.set(t, new Set())
      adj.get(s)!.add(tLabel)
      adj.get(t)!.add(sLabel)
    }

    const nodes: IndexedNode[] = rawNodes.map((n) => ({
      id: n.id,
      label: n.label,
      community: n.community,
      neighbors: [...(adj.get(n.id) ?? [])].slice(0, 4),
    }))

    const entry: CachedGraph = {
      revision,
      status: {
        available: nodes.length > 0,
        reason: nodes.length > 0 ? 'ready' : 'invalid',
        nodeCount: nodes.length,
        edgeCount,
        communityCount: communities.size,
      },
      nodes,
    }
    cache.set(graphFile, entry)
    return entry
  } catch {
    const invalidEntry: CachedGraph = {
      revision,
      status: { available: false, reason: 'invalid', nodeCount: 0, edgeCount: 0, communityCount: 0 },
      nodes: [],
    }
    cache.set(graphFile, invalidEntry)
    return invalidEntry
  }
}

export function graphifyRevision(worktree: string) {
  const graph = loadGraph(worktree)
  return graph?.status.available ? graph.revision : undefined
}

export function inspectGraphifyStatus(worktree?: string): GraphifyStatus {
  if (!worktree) {
    return { available: false, reason: 'not_present', nodeCount: 0, edgeCount: 0, communityCount: 0 }
  }
  const loaded = loadGraph(worktree)
  if (!loaded) {
    return { available: false, reason: 'not_present', nodeCount: 0, edgeCount: 0, communityCount: 0 }
  }
  return loaded.status
}

/**
 * Query optional read-only graphify-out/graph.json for matching module relationships.
 * Gracefully returns [] when Graphify is absent, invalid, or contains no matching nodes.
 */
export function queryGraphifySummary(
  worktree: string | undefined,
  queryTerms: readonly string[],
  maxChars: number,
  onSelected?: (revision: string) => void,
  duplicate?: (body: string) => boolean,
  onFiltered?: (reason: 'filtered_duplicate' | 'filtered_budget' | 'filtered_coverage') => void,
): string[] {
  if (!worktree || maxChars <= 0 || queryTerms.length === 0) return []
  const loaded = loadGraph(worktree)
  if (!loaded || !loaded.status.available) return []

  const terms = queryTerms.map((t) => t.toLowerCase()).filter((t) => t.length >= 3)
  if (terms.length === 0) return []

  const scored: Array<{ node: IndexedNode; hits: number }> = []
  for (const node of loaded.nodes) {
    const hay = `${node.label} ${node.id} ${node.community ?? ''}`.toLowerCase()
    let hits = 0
    for (const term of terms) {
      if (hay.includes(term)) hits++
    }
    if (hits > 0) scored.push({ node, hits })
  }
  if (!scored.length) onFiltered?.('filtered_coverage')
  scored.sort((a, b) => b.hits - a.hits || b.node.neighbors.length - a.node.neighbors.length)

  const lines: string[] = []
  let total = 0
  for (const { node } of scored) {
    if (lines.length >= 2) break
    const suffix = node.neighbors.length > 0 ? ` (neighbors: ${node.neighbors.join(', ')})` : ''
    const line = `- [graphify/module] ${node.label}${suffix}`
    if (lines.includes(line) || duplicate?.(node.label)) { onFiltered?.('filtered_duplicate'); continue }
    const checked = validateMemoryBody(line)
    if (!checked.ok) continue
    const nextLen = total + (lines.length > 0 ? 1 : 0) + line.length
    if (nextLen > maxChars) { onFiltered?.('filtered_budget'); continue }
    lines.push(line)
    total = nextLen
  }
  if (lines.length) onSelected?.(loaded.revision)
  return lines
}
