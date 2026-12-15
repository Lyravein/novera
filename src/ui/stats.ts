import type { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from '../control/client.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type StatsReadData = {
  counts: {
    memories: number
    activeGrants: number
    openCheckpoints: number
    episodes: number
    activeProcedures: number
    activeSkills: number
    companions: number
  }
  retrieval: {
    sampleCount: number
    injectedCount: number
    skippedEmptyCount: number
    skippedSlowCount: number
    p50LatencyMs: number
    p95LatencyMs: number
    maxLatencyMs: number
    avgEstimatedTokens: number
    handoffInjections: number
    suggestionInjections: number
    graphifyInjections: number
    unknownOutcomes: number
    dailyTrends: Array<{ day: string; samples: number; injected: number; avgLatencyMs: number }>
  }
  graphify: { available: boolean; reason: string; nodeCount: number; edgeCount: number }
  platform: { currentTarget: string; supportLevel: string }
  reportText: string
}

export async function runStatsCommand(deps: {
  ctx: TuiContext
  client: LocalControlClient
  command: 'stats' | 'report'
  signal: AbortSignal
  isSameLocation: () => boolean
}): Promise<void> {
  const { ctx, client, command, signal, isSameLocation } = deps
  const res = await client.request<StatsReadData>('read.stats', {
    scopeKind: 'project',
  }, signal)
  if (!res.ok || signal.aborted || !isSameLocation()) return
  const d = res.data

  if (command === 'report') {
    await ctx.ui.dialog.alert({
      title: 'Novera diagnostic report',
      message: d.reportText,
    })
    return
  }

  const r = d.retrieval
  const trends = d.retrieval.dailyTrends.length > 0
    ? d.retrieval.dailyTrends
        .slice(0, 3)
        .map((t) => `${t.day}: ${t.injected}/${t.samples} (${t.avgLatencyMs}ms)`)
        .join('\n')
    : 'No samples yet'

  const lines = [
    `Samples: ${r.sampleCount} | Injected: ${r.injectedCount} | Unknown outcomes: ${r.unknownOutcomes}`,
    `Latency: p50=${r.p50LatencyMs}ms p95=${r.p95LatencyMs}ms | Avg tokens: ${r.avgEstimatedTokens}`,
    `Store: ${d.counts.memories} mem, ${d.counts.activeProcedures} procs, ${d.counts.activeSkills} skills`,
    `Graphify: ${d.graphify.available ? `${d.graphify.nodeCount} nodes` : d.graphify.reason} | Host: ${d.platform.currentTarget} (${d.platform.supportLevel})`,
    `Recent days:\n${trends}`,
  ]
  await ctx.ui.dialog.alert({
    title: 'Novera stats',
    message: lines.join('\n'),
  })
}
