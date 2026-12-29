import { createAdmissionTraceStore } from './admission-store.js'
import { randomUUID } from 'node:crypto'
import type { SqliteDb } from './db.js'
import { isValidScope } from './scope.js'

export type RetrievalSampleInput = {
  scope: string
  latencyMs: number
  injected: boolean
  skippedSlow: boolean
  estimatedTokens: number
  itemCount: number
  hasHandoff: boolean
  hasSuggestion: boolean
  hasGraphify: boolean
}

export type DailyTrendPoint = {
  day: string
  samples: number
  injected: number
  avgLatencyMs: number
  estimatedTokens: number
}

export type RetrievalStatsSummary = {
  sampleCount: number
  injectedCount: number
  skippedEmptyCount: number
  skippedSlowCount: number
  p50LatencyMs: number
  p95LatencyMs: number
  maxLatencyMs: number
  totalEstimatedTokens: number
  avgEstimatedTokens: number
  handoffInjections: number
  suggestionInjections: number
  graphifyInjections: number
  unknownOutcomes: number
  dailyTrends: DailyTrendPoint[]
}

type MetricRow = {
  latency_ms: number
  injected: number
  skipped_slow: number
  estimated_tokens: number
  has_handoff: number
  has_suggestion: number
  has_graphify: number
}

type DayRow = {
  day_bucket: string
  samples: number
  injected: number
  avg_latency: number
  tokens: number
}

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_ROWS_PER_SCOPE = 2000

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]
}

type TimedSample = RetrievalSampleInput & { nowMs: number; locationGeneration?: string }
export type MetricsBuffer = ReturnType<typeof createMetricsBuffer>

export function createMetricsBuffer(store: Pick<MetricsStore, 'recordSamplesBatch' | 'pruneMetrics'> & Partial<Pick<MetricsStore, 'locationGeneration'>>) {
  const pending = new Set<TimedSample>()
  let overflow = 0

  function push(input: RetrievalSampleInput, nowMs = Date.now()): void {
    if (pending.size >= 500) {
      pending.delete(pending.values().next().value!)
      overflow++
    }
    pending.add({ ...input, nowMs, locationGeneration: store.locationGeneration?.(input.scope) })
  }

  function snapshot() {
    const samples = Array.from(pending)
    return {
      write: (transaction?: SqliteDb['runImmediate']) => samples.length ? store.recordSamplesBatch(samples, transaction) : 0,
      acknowledge: () => { for (const sample of samples) pending.delete(sample) },
    }
  }

  function flush(): number {
    const batch = snapshot()
    const count = batch.write()
    batch.acknowledge()
    return count
  }

  return { push, pendingCount: () => pending.size, overflowCount: () => overflow, snapshot, flush }
}

export type MetricsStore = ReturnType<typeof createMetricsStore>

export function createMetricsStore(db: SqliteDb) {
  const { locationGeneration } = createAdmissionTraceStore(db)
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function recordRetrievalSample(input: RetrievalSampleInput, nowMs = Date.now()): void {
    assertScope(input.scope)
    const dayBucket = new Date(nowMs).toISOString().slice(0, 10)
    const latency = Math.max(0, Math.round(input.latencyMs))
    const tokens = Math.max(0, Math.round(input.estimatedTokens))
    const items = Math.max(0, Math.round(input.itemCount))

    db.run(
      `INSERT INTO retrieval_metrics(
        id, scope, day_bucket, latency_ms, injected, skipped_slow,
        estimated_tokens, item_count, has_handoff, has_suggestion, has_graphify, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        randomUUID(),
        input.scope,
        dayBucket,
        latency,
        input.injected ? 1 : 0,
        input.skippedSlow ? 1 : 0,
        tokens,
        items,
        input.hasHandoff ? 1 : 0,
        input.hasSuggestion ? 1 : 0,
        input.hasGraphify ? 1 : 0,
        nowMs,
      ],
    )
  }

  function recordSamplesBatch(samples: readonly TimedSample[], transaction = db.runImmediate): number {
    return transaction(() => {
      let count = 0
      for (const sample of samples) {
        if (sample.locationGeneration !== undefined && sample.locationGeneration !== locationGeneration(sample.scope)) continue
        recordRetrievalSample(sample, sample.nowMs)
        count++
      }
      return count
    })
  }

  function pruneMetrics(scope: string, nowMs = Date.now()): number {
    assertScope(scope)
    return db.run(
      `DELETE FROM retrieval_metrics WHERE scope=? AND (created_at < ? OR rowid IN (
        SELECT rowid FROM retrieval_metrics WHERE scope=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
      ))`,
      [scope, nowMs - 30 * DAY_MS, scope, MAX_ROWS_PER_SCOPE],
    ).changes
  }

  function summarizeRetrieval(scope: string, nowMs = Date.now()): RetrievalStatsSummary {
    assertScope(scope)
    const cutoff = nowMs - 30 * DAY_MS
    const rows = db.query<MetricRow, [string, number]>(
      `SELECT latency_ms, injected, skipped_slow, estimated_tokens, has_handoff, has_suggestion, has_graphify
       FROM retrieval_metrics
       WHERE scope=? AND created_at >= ?
       ORDER BY latency_ms ASC`,
    ).all(scope, cutoff)

    const latencies = rows.map((r) => r.latency_ms)
    let injectedCount = 0
    let skippedSlowCount = 0
    let skippedEmptyCount = 0
    let totalEstimatedTokens = 0
    let handoffInjections = 0
    let suggestionInjections = 0
    let graphifyInjections = 0

    for (const r of rows) {
      if (r.injected === 1) {
        injectedCount++
        totalEstimatedTokens += r.estimated_tokens
      } else if (r.skipped_slow === 1) {
        skippedSlowCount++
      } else {
        skippedEmptyCount++
      }
      if (r.has_handoff === 1) handoffInjections++
      if (r.has_suggestion === 1) suggestionInjections++
      if (r.has_graphify === 1) graphifyInjections++
    }

    const dailyRows = db.query<DayRow, [string, number]>(
      `SELECT day_bucket, count(*) AS samples, sum(injected) AS injected,
              round(avg(latency_ms)) AS avg_latency, sum(estimated_tokens) AS tokens
       FROM retrieval_metrics
       WHERE scope=? AND created_at >= ?
       GROUP BY day_bucket
       ORDER BY day_bucket DESC LIMIT 7`,
    ).all(scope, cutoff)

    return {
      sampleCount: rows.length,
      injectedCount,
      skippedEmptyCount,
      skippedSlowCount,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      maxLatencyMs: latencies.length > 0 ? latencies[latencies.length - 1] : 0,
      totalEstimatedTokens,
      avgEstimatedTokens: injectedCount > 0 ? Math.round(totalEstimatedTokens / injectedCount) : 0,
      handoffInjections,
      suggestionInjections,
      graphifyInjections,
      unknownOutcomes: injectedCount,
      dailyTrends: dailyRows.map((d) => ({
        day: d.day_bucket,
        samples: d.samples,
        injected: d.injected ?? 0,
        avgLatencyMs: d.avg_latency ?? 0,
        estimatedTokens: d.tokens ?? 0,
      })),
    }
  }

  return {
    locationGeneration,
    recordRetrievalSample,
    recordSamplesBatch,
    pruneMetrics,
    summarizeRetrieval,
  }
}
