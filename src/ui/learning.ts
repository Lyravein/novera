import type { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from '../control/client.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type PreviewData = {
  planId: string
  planHash: string
  scopeKind: 'project' | 'global'
  action: string
  summary: string
  consequences: string
}

type LearningReadData = {
  settings: {
    inferenceMode: 'auto' | 'custom' | 'local' | 'offline'
    customModel: string | null
    paused: boolean
    localOnlyDisclosure: boolean
  }
  procedures: Array<{
    id: string
    title: string
    status: string
    confidence: number
    verifiedTasks: number
  }>
  jobs: Array<{ id: string; status: string; lastErrorCode: string | null }>
  episodeCount: number
}

export type LearningCommand = 'reflect' | 'learn' | 'settings'

export async function runLearningCommand(deps: {
  ctx: TuiContext
  client: LocalControlClient
  command: LearningCommand
  signal: AbortSignal
  isSameLocation: () => boolean
  confirmAndCommit: (preview: PreviewData) => Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'>
}): Promise<void> {
  const { ctx, client, command, signal, isSameLocation, confirmAndCommit } = deps

  const stateRes = await client.request<LearningReadData>('read.learning', {
    scopeKind: 'project',
  }, signal)
  if (!stateRes.ok || signal.aborted || !isSameLocation()) return
  const state = stateRes.data

  if (command === 'settings') {
    const choice = await ctx.ui.dialog.select<string>({
      title: 'Learning settings',
      options: [
        {
          title: 'Inference mode',
          value: 'mode',
          description: `Current: ${state.settings.inferenceMode}`,
        },
        {
          title: state.settings.paused ? 'Resume learning' : 'Pause learning',
          value: 'pause',
          description: `Currently ${state.settings.paused ? 'paused' : 'active'}`,
        },
        {
          title: state.settings.localOnlyDisclosure ? 'Allow granted remote chat' : 'Local-only remote chat',
          value: 'localOnly',
          description: state.settings.localOnlyDisclosure ? 'Currently suppressed on remote' : 'Currently uses grants',
        },
        {
          title: 'Run retention cleanup',
          value: 'retention',
          description: 'Archive old candidates and purge expired episodes',
        },
      ],
    })
    if (!choice || signal.aborted || !isSameLocation()) return

    let payload: Record<string, unknown>
    if (choice === 'mode') {
      const mode = await ctx.ui.dialog.select<'auto' | 'local' | 'offline' | 'custom'>({
        title: 'Select inference mode',
        options: [
          { title: 'auto', value: 'auto', description: 'Local or verified free models with grant' },
          { title: 'local', value: 'local', description: 'Approved local endpoints only' },
          { title: 'offline', value: 'offline', description: 'Deterministic only, zero model calls' },
          { title: 'custom', value: 'custom', description: 'Explicit provider/model destination' },
        ],
      })
      if (!mode || signal.aborted || !isSameLocation()) return
      let customModel: string | null | undefined
      if (mode === 'custom') {
        const entered = await ctx.ui.dialog.prompt({
          title: 'Custom model destination',
          placeholder: 'provider/model',
          value: state.settings.customModel ?? '',
        })
        if (!entered || signal.aborted || !isSameLocation()) return
        customModel = entered
      } else {
        customModel = null
      }
      payload = {
        type: 'settings.update',
        scopeKind: 'project',
        inferenceMode: mode,
        customModel,
      }
    } else if (choice === 'pause') {
      payload = {
        type: 'settings.update',
        scopeKind: 'project',
        paused: !state.settings.paused,
      }
    } else if (choice === 'localOnly') {
      payload = {
        type: 'settings.update',
        scopeKind: 'project',
        localOnlyDisclosure: !state.settings.localOnlyDisclosure,
      }
    } else {
      payload = { type: 'retention.run', scopeKind: 'project' }
    }

    const prev = await client.request<PreviewData>('preview', payload, signal)
    if (!prev.ok) return
    const outcome = await confirmAndCommit(prev.data)
    if (!signal.aborted && isSameLocation() && outcome === 'committed') {
      ctx.ui.toast.show({
        message: choice === 'retention' ? 'Retention completed' : 'Settings updated',
        variant: 'success',
      })
    }
    return
  }

  const choice = await ctx.ui.dialog.select<string>({
    title: 'Adaptive learning',
    options: [
      {
        title: 'Run pending reflection',
        value: 'reflect',
        description: `${state.episodeCount} episodes, ${state.jobs.length} recent jobs`,
      },
      {
        title: 'Invalidate learned procedure',
        value: 'invalidate',
        description: `${state.procedures.length} procedures tracked`,
      },
    ],
  })
  if (!choice || signal.aborted || !isSameLocation()) return

  if (choice === 'reflect') {
    const res = await client.request<{ completed: number; deferred: number }>('learning.reflect', {
      scopeKind: 'project',
      maxJobs: 3,
    }, signal)
    if (signal.aborted || !isSameLocation()) return
    if (!res.ok) ctx.ui.toast.show({ message: 'Reflection unavailable' })
    else ctx.ui.toast.show({ message: 'Reflection finished', variant: 'success' })
    return
  }

  const eligible = state.procedures.filter((p) => p.status !== 'invalidated')
  if (eligible.length === 0) {
    ctx.ui.toast.show({ message: 'No active procedures' })
    return
  }
  const procId = await ctx.ui.dialog.select<string>({
    title: 'Select procedure',
    options: eligible.map((p) => ({
      title: p.title.slice(0, 56),
      value: p.id,
      description: `${p.status} | conf ${p.confidence.toFixed(2)} | tasks ${p.verifiedTasks}`,
    })),
  })
  if (!procId || signal.aborted || !isSameLocation()) return

  const prev = await client.request<PreviewData>('preview', {
    type: 'procedure.invalidate',
    scopeKind: 'project',
    procedureId: procId,
  }, signal)
  if (!prev.ok) return
  const outcome = await confirmAndCommit(prev.data)
  if (!signal.aborted && isSameLocation() && outcome === 'committed') {
    ctx.ui.toast.show({ message: 'Procedure invalidated', variant: 'success' })
  }
}
