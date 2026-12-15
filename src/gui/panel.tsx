import { usePlugin, type MountedSession } from '@opencode/plugin/gui'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import { doctor, novera } from '../rpc.js'
import { callControl, confirmAndCommitDesktop, probeControl, runRememberFlow, type DesktopTarget } from './actions.js'

type MemoryItem = {
  readonly id: number
  readonly fact: string
  readonly revision: number
  readonly body: string
  readonly kind: string
  readonly origin: string
}

type StatsReadData = {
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
  readonly graphify: { readonly available: boolean; readonly nodeCount: number; readonly reason: string }
}

export function NoveraDesktopPanel(props: {
  readonly session: MountedSession
  readonly onRun: (cmd: string) => void
  readonly onOpenSettings: () => void
}) {
  const ctx = usePlugin()
  const [loading, setLoading] = createSignal(true)
  const [controlsState, setControlsState] = createSignal<'local-only' | 'locked'>('locked')
  const [healthTone, setHealthTone] = createSignal<'ok' | 'warn' | 'error'>('warn')
  const [statusLabel, setStatusLabel] = createSignal('checking')
  const [statusDetail, setStatusDetail] = createSignal('Checking Novera status...')
  const [lockReason, setLockReason] = createSignal('')
  const [stats, setStats] = createSignal<StatsReadData | undefined>(undefined)
  const [memories, setMemories] = createSignal<readonly MemoryItem[]>([])
  const [query, setQuery] = createSignal('')
  const [nonce, setNonce] = createSignal(0)

  const target = (): DesktopTarget | undefined => {
    const dir = props.session.location?.directory
    if (!dir) return undefined
    return {
      serverId: props.session.server.id,
      directory: dir,
      client: props.session.server.client,
      sessionId: props.session.id,
    }
  }

  createEffect(() => {
    void nonce()
    const t = target()
    const ac = new AbortController()
    onCleanup(() => ac.abort())

    if (!t) {
      setControlsState('locked')
      setHealthTone('warn')
      setStatusLabel('locked')
      setStatusDetail('Waiting for session location')
      setLockReason('Waiting for session location')
      setLoading(false)
      return
    }

    setLoading(true)
    void (async () => {
      try {
        const docPromise = t.client
          .rpc(novera)
          .doctorSummary({}, { location: { directory: t.directory }, signal: ac.signal })
          .then((raw) => doctor.parse(raw))
          .catch(() => undefined)
        const [doc, probe] = await Promise.all([docPromise, probeControl(ctx, t, ac.signal)])
        if (ac.signal.aborted) return

        if (!doc) {
          setHealthTone('error')
          setStatusLabel('offline')
          setStatusDetail('Novera server unavailable')
        } else if (doc.finding !== 'ok') {
          setHealthTone('error')
          setStatusLabel('degraded')
          setStatusDetail(`Novera: ${doc.finding}`)
        }

        if (!probe.available) {
          setControlsState('locked')
          setLockReason(probe.reason)
          if (doc && doc.finding === 'ok') {
            setHealthTone('warn')
            setStatusLabel('locked')
            setStatusDetail(`DB ready; private controls locked (${probe.reason})`)
          }
          setStats(undefined)
          setMemories([])
          return
        }
        setControlsState('local-only')
        setLockReason('')

        const [statsRes, memRes, learnRes] = await Promise.all([
          callControl<StatsReadData>(ctx, t, 'read.stats', { scopeKind: 'project' }, ac.signal),
          callControl<{ items: MemoryItem[] }>(
            ctx,
            t,
            'read.list',
            { scopeKind: 'project', limit: 30, offset: 0 },
            ac.signal,
          ),
          callControl<{ settings: { paused: boolean } }>(
            ctx,
            t,
            'read.learning',
            { scopeKind: 'project' },
            ac.signal,
          ),
        ])
        if (ac.signal.aborted) return
        if (statsRes.ok) setStats(statsRes.data)
        if (memRes.ok) setMemories(memRes.data.items)
        if (doc && doc.finding === 'ok') {
          if (learnRes.ok && learnRes.data.settings.paused) {
            setHealthTone('warn')
            setStatusLabel('paused')
            setStatusDetail('DB ready; local-only (learning paused)')
          } else {
            setHealthTone('ok')
            setStatusLabel('local-only')
            setStatusDetail('Server ready, DB ready, local-only')
          }
        }
      } finally {
        if (!ac.signal.aborted) setLoading(false)
      }
    })()
  })

  const filteredMemories = () => {
    const q = query().trim().toLowerCase()
    if (!q) return memories()
    return memories().filter((m) => m.body.toLowerCase().includes(q) || m.kind.toLowerCase().includes(q))
  }

  const refresh = () => setNonce((n) => n + 1)

  const rememberAndRefresh = async () => {
    const t = target()
    if (!t) return
    if (await runRememberFlow(ctx, t)) refresh()
  }

  const forgetMemory = async (item: MemoryItem) => {
    const t = target()
    if (!t) return
    const prev = await callControl<{
      planId: string
      planHash: string
      scopeKind: 'project' | 'global'
      action: string
      summary: string
      consequences: string
    }>(ctx, t, 'preview', { type: 'forget', scopeKind: 'project', fact: item.fact })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, t, prev.data, true)
    if (outcome === 'committed') {
      ctx.toast.show({ title: 'Memory forgotten', variant: 'success' })
      refresh()
    }
  }

  return (
    <div class="novera-panel">
      <div class="novera-header">
        <div class="novera-title-row">
          <ctx.ui.Icon name="brain" size="normal" />
          <span>Novera</span>
          <span class="novera-badge" title={statusDetail()}>
            <span class={`novera-dot novera-dot--${healthTone()}`} aria-hidden="true" />
            <span>{statusLabel()}</span>
          </span>
        </div>
        <div class="novera-actions">
          <ctx.ui.IconButton icon="refresh" label="Refresh Novera" onClick={refresh} />
          <ctx.ui.IconButton icon="settings-gear" label="Novera Settings" onClick={props.onOpenSettings} />
        </div>
      </div>

      <div class="novera-quick-bar">
        <ctx.ui.Button size="small" icon="plus" onClick={() => void rememberAndRefresh()}>
          Remember
        </ctx.ui.Button>
        <ctx.ui.Button size="small" onClick={() => props.onRun('handoff')}>
          Handoff
        </ctx.ui.Button>
        <ctx.ui.Button size="small" onClick={() => props.onRun('backup')}>
          Backup
        </ctx.ui.Button>
        <ctx.ui.Button size="small" onClick={() => props.onRun('reflect')}>
          Reflect
        </ctx.ui.Button>
        <ctx.ui.Button size="small" icon="help" onClick={() => props.onRun('help')}>
          Commands
        </ctx.ui.Button>
      </div>

      <Show when={!loading()} fallback={<ctx.ui.Loader size="normal" />}>
        <Show
          when={controlsState() === 'local-only' && stats()}
          fallback={
            <div class="novera-card">
              <div class="novera-card-label">Private controls locked</div>
              <div class="novera-muted">
                Local owner desktop sidecar session required ({lockReason() || 'locked'}).
              </div>
            </div>
          }
        >
          {(s) => (
            <>
              <div class="novera-grid">
                <div class="novera-card">
                  <span class="novera-card-label">Memories</span>
                  <span class="novera-card-value">{s().counts.memories}</span>
                </div>
                <div class="novera-card">
                  <span class="novera-card-label">Skills / Procs</span>
                  <span class="novera-card-value">
                    {s().counts.activeSkills} / {s().counts.activeProcedures}
                  </span>
                </div>
                <div class="novera-card">
                  <span class="novera-card-label">Open Handoffs</span>
                  <span class="novera-card-value">{s().counts.openCheckpoints}</span>
                </div>
                <div class="novera-card">
                  <span class="novera-card-label">Retrieval p50 / p95</span>
                  <span class="novera-card-value">
                    {s().retrieval.p50LatencyMs} / {s().retrieval.p95LatencyMs} ms
                  </span>
                </div>
              </div>

              <div class="novera-section-title">Project memories ({filteredMemories().length})</div>
              <ctx.ui.TextInput
                label="Filter memories"
                type="search"
                placeholder="Filter memories..."
                value={query()}
                onInput={setQuery}
              />

              <Show
                when={filteredMemories().length > 0}
                fallback={<div class="novera-muted">No matching project memories.</div>}
              >
                <div class="novera-memory-list">
                  <For each={filteredMemories()}>
                    {(item) => (
                      <div class="novera-memory-item">
                        <div class="novera-memory-meta">
                          <span>
                            {item.kind} | rev {item.revision} | {item.origin}
                          </span>
                          <ctx.ui.IconButton
                            icon="trash"
                            label="Forget memory"
                            size="small"
                            onClick={() => void forgetMemory(item)}
                          />
                        </div>
                        <div class="novera-memory-body">{item.body}</div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}
