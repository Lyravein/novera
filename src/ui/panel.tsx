import type { Plugin } from '@opencode/plugin/tui'
import { readOwnerPanel } from './admission.js'
import { claimLabel, type ClaimsPage } from './claims.js'
import { createEffect, createSignal, onCleanup, onMount } from 'solid-js'
import { openControls } from './controls.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

export type NoveraHealthSnapshot = {
  readonly version?: string
  readonly server: 'ready' | 'unavailable'
  readonly storage: 'ready' | 'unavailable'
  readonly controls: 'local-only' | 'locked'
  readonly ready: boolean
}

type PanelStatsSummary = {
  readonly counts: {
    readonly memories: number
    readonly openCheckpoints: number
    readonly activeProcedures: number
    readonly activeSkills: number
  }
  readonly retrieval: {
    readonly sampleCount: number
    readonly p50LatencyMs: number
    readonly p95LatencyMs: number
  }
  readonly graphify: {
    readonly available: boolean
    readonly nodeCount: number
    readonly reason: string
  }
}

function statusDotColor(s: NoveraHealthSnapshot, hasLiveStats = false): string {
  if ((s.ready && s.storage === 'ready' && s.controls === 'local-only') || (!s.ready && hasLiveStats)) {
    return '#22c55e'
  }
  if (s.ready && s.storage === 'ready' && s.controls === 'locked') {
    return '#eab308'
  }
  return '#ef4444'
}

/** Renders a coarse, non-sensitive Novera status indicator for footer/sidebar slots. */
export function NoveraStatusBadge(props: {
  readonly status: () => NoveraHealthSnapshot
  readonly compact?: boolean
}) {
  const label = () => {
    const s = props.status()
    if (!s.ready) return props.compact ? 'Novera: offline' : 'Novera: unavailable'
    if (props.compact) return `Novera: ${s.controls}`
    return `Novera: ${s.storage === 'ready' ? 'ready' : 'degraded'} (${s.controls})`
  }

  return (
    <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
      <text fg={statusDotColor(props.status())}>●</text>
      <text>{label()}</text>
    </box>
  )
}

/** Renders the Novera session panel or full-page dashboard in OpenTUI. */
export function NoveraPanelView(props: {
  readonly ctx: TuiContext
  readonly status: () => NoveraHealthSnapshot
  readonly onClose: () => void
  readonly onRefreshHealth?: () => void
}) {
  const [stats, setStats] = createSignal<PanelStatsSummary | undefined>(undefined)
  const [loading, setLoading] = createSignal(true)

  const [summary, setSummary] = createSignal<string>()
  const [conflicts, setConflicts] = createSignal<string>()
  onMount(() => props.onRefreshHealth?.())
  createEffect(() => {
    const location = JSON.stringify(props.ctx.location)
    const status = props.status()
    setStats(undefined)
    setSummary(undefined)
    setConflicts(undefined)
    setLoading(false)
    if (!status.ready || status.controls !== 'local-only' || status.storage !== 'ready') return
    let disposed = false
    let request: AbortController | undefined
    const current = () => !disposed && JSON.stringify(props.ctx.location) === location && props.status() === status
    async function refresh() {
      if (request || disposed) return
      const ac = new AbortController()
      request = ac
      const timer = setTimeout(() => ac.abort(), 3000)
      let updated = false
      try {
        const client = await openControls(props.ctx, ac.signal)
        if (!client) return
        try {
          const page = await readOwnerPanel<PanelStatsSummary>(client, ac.signal, current)
          if (!page || !current() || ac.signal.aborted) return
          const result = await client.request<ClaimsPage>('read.claims', { scopeKind: 'project', statuses: ['conflicted'] }, ac.signal)
          if (!result.ok || !current() || ac.signal.aborted) return
          setConflicts(result.data.claims.map(claimLabel).join('\n'))
          setStats(page.stats)
          setSummary(page.summary)
          updated = true
        } finally { client.close() }
      } catch {
        // Losing the owner channel invalidates both private snapshots.
      } finally {
        clearTimeout(timer)
        request = undefined
        if (!disposed) {
          setLoading(false)
          if (!updated) { setStats(undefined); setSummary(undefined); setConflicts(undefined) }
        }
      }
    }
    setLoading(true)
    void refresh()
    const interval = setInterval(() => {
      if (current()) void refresh()
      else { setStats(undefined); setSummary(undefined); setConflicts(undefined); request?.abort() }
    }, 3000)
    onCleanup(() => {
      disposed = true
      clearInterval(interval)
      request?.abort()
    })
  })

  const headerLine = () => {
    const s = props.status()
    const ver = s.version ? ` v${s.version}` : ''
    if (!s.ready && stats()) {
      return `Novera${ver} | server: checking | storage: ready | controls: local-only`
    }
    return `Novera${ver} | server: ${s.server} | storage: ${s.storage} | controls: ${s.controls}`
  }

  const projectLine = () => {
    if (loading()) return 'Loading project summary...'
    const d = stats()
    if (!d) return 'Private stats locked (local owner session required)'
    return (
      `Project Summary: Memories: ${d.counts.memories} | Checkpoints: ${d.counts.openCheckpoints} | ` +
      `Procs: ${d.counts.activeProcedures} | Skills: ${d.counts.activeSkills}`
    )
  }

  const retrievalLine = () => {
    const d = stats()
    if (!d) return ''
    const g = d.graphify.available ? `${d.graphify.nodeCount} nodes` : d.graphify.reason
    return (
      `Retrieval: ${d.retrieval.sampleCount} samples, p50=${d.retrieval.p50LatencyMs}ms, ` +
      `p95=${d.retrieval.p95LatencyMs}ms | Graphify: ${g}`
    )
  }

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <text>Novera Dashboard</text>
      <box flexDirection="row" gap={1}>
        <text fg={statusDotColor(props.status(), Boolean(stats()))}>●</text>
        <text>{headerLine()}</text>
      </box>
      <text>{projectLine()}</text>
      <text>{retrievalLine()}</text>
      <text>Admission: {summary() ?? 'unavailable'}</text>
      {conflicts() && <text>Review with /novera claims{'\n'}{conflicts()}</text>}
      <text>Commands: /novera help | remember | memory | assert | claims | cards | handoff | resume | skills | why | stats | settings | backup | doctor</text>
      <text>Run /novera panel again or press Esc to close.</text>
    </box>
  )
}
