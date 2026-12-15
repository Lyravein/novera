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

type CheckpointItem = {
  id: string
  sessionId: string
  revision: number
  status: string
  goal: string
  currentState: string
  resumed: boolean
}

type BootstrapCursorItem = {
  mode: 'recent' | 'fresh' | 'all'
  status: 'idle' | 'running' | 'paused' | 'completed'
  processedSessions: number
  skippedSessions: number
  importedFacts: number
}

export type ContinuityCommand = 'handoff' | 'resume' | 'import' | 'relink'

type ProjectCandidateItem = {
  id: string
  directory: string
  existsOnDisk: boolean
  memoryCount: number
  procedureCount: number
  skillCount: number
}

export async function runContinuityCommand(deps: {
  ctx: TuiContext
  client: LocalControlClient
  command: ContinuityCommand
  signal: AbortSignal
  isSameLocation: () => boolean
  confirmAndCommit: (preview: PreviewData) => Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'>
}): Promise<void> {
  const { ctx, client, command, signal, isSameLocation, confirmAndCommit } = deps

  if (command === 'handoff') {
    const goal = await ctx.ui.dialog.prompt({
      title: 'Handoff goal',
      placeholder: 'Describe the active task goal...',
    })
    if (!goal || signal.aborted || !isSameLocation()) return

    const currentState = await ctx.ui.dialog.prompt({
      title: 'Current state',
      placeholder: 'Summarize verified progress and next steps...',
    })
    if (!currentState || signal.aborted || !isSameLocation()) return

    const prev = await client.request<PreviewData>('preview', {
      type: 'checkpoint.save',
      scopeKind: 'project',
      status: 'open',
      goal,
      currentState,
    }, signal)
    if (!prev.ok) {
      if (!signal.aborted && isSameLocation()) {
        ctx.ui.toast.show({
          message: prev.code === 'rejected' ? 'Rejected by privacy filter' : 'Handoff unavailable',
        })
      }
      return
    }
    const outcome = await confirmAndCommit(prev.data)
    if (signal.aborted || !isSameLocation()) return
    if (outcome === 'committed') ctx.ui.toast.show({ message: 'Handoff saved', variant: 'success' })
    else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Changed before confirm' })
    else if (outcome === 'unavailable') ctx.ui.toast.show({ message: 'Handoff unavailable' })
    return
  }

  if (command === 'resume') {
    const listed = await client.request<{ checkpoints: CheckpointItem[] }>('read.checkpoints', {
      scopeKind: 'project',
      includeCompleted: false,
      limit: 20,
    }, signal)
    if (!listed.ok || signal.aborted || !isSameLocation()) return
    if (listed.data.checkpoints.length === 0) {
      ctx.ui.toast.show({ message: 'No open handoffs' })
      return
    }

    const selectedId = await ctx.ui.dialog.select<string>({
      title: 'Select handoff',
      options: listed.data.checkpoints.map((cp) => ({
        title: `${cp.resumed ? '[active] ' : ''}${cp.goal.slice(0, 56)}`,
        value: cp.id,
        description: `${cp.status} | rev ${cp.revision} | ${cp.currentState.slice(0, 48)}`,
      })),
    })
    if (!selectedId || signal.aborted || !isSameLocation()) return

    const action = await ctx.ui.dialog.select<'checkpoint.resume' | 'checkpoint.complete'>({
      title: 'Handoff action',
      options: [
        { title: 'Resume handoff', value: 'checkpoint.resume', description: 'Use in next model request' },
        { title: 'Mark completed', value: 'checkpoint.complete', description: 'Close this handoff' },
      ],
    })
    if (!action || signal.aborted || !isSameLocation()) return

    const prev = await client.request<PreviewData>('preview', {
      type: action,
      scopeKind: 'project',
      checkpointId: selectedId,
    }, signal)
    if (!prev.ok) return

    const outcome = await confirmAndCommit(prev.data)
    if (signal.aborted || !isSameLocation()) return
    if (outcome === 'committed') {
      ctx.ui.toast.show({
        message: action === 'checkpoint.resume' ? 'Handoff resumed' : 'Handoff completed',
        variant: 'success',
      })
    } else if (outcome === 'stale') {
      ctx.ui.toast.show({ message: 'Changed before confirm' })
    }
    return
  }

  if (command === 'relink') {
    const listed = await client.request<{ projects: ProjectCandidateItem[] }>('read.projects', {
      scopeKind: 'project',
    }, signal)
    if (!listed.ok || signal.aborted || !isSameLocation()) return
    if (listed.data.projects.length === 0) {
      ctx.ui.toast.show({ message: 'No other project scopes with data to relink' })
      return
    }
    const sourceScopeId = await ctx.ui.dialog.select<string>({
      title: 'Relink from previous project scope',
      options: listed.data.projects.map((p) => ({
        title: `${p.existsOnDisk ? '[exists]' : '[moved]'} ${p.directory}`,
        value: p.id,
        description: `${p.memoryCount} mem, ${p.procedureCount} procs, ${p.skillCount} skills`,
      })),
    })
    if (!sourceScopeId || signal.aborted || !isSameLocation()) return
    const prev = await client.request<PreviewData>('preview', {
      type: 'project.relink',
      scopeKind: 'project',
      sourceScopeId,
    }, signal)
    if (!prev.ok) return
    const outcome = await confirmAndCommit(prev.data)
    if (signal.aborted || !isSameLocation()) return
    if (outcome === 'committed') ctx.ui.toast.show({ message: 'Project scope relinked', variant: 'success' })
    else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Changed before confirm; retry' })
    return
  }

  const statusRes = await client.request<{ cursor: BootstrapCursorItem | null }>('read.bootstrap', {
    scopeKind: 'project',
  }, signal)
  if (!statusRes.ok || signal.aborted || !isSameLocation()) return
  const cursor = statusRes.data.cursor

  const options: Array<{ title: string; value: string; description: string }> = [
    { title: 'Import recent (30d)', value: 'start:recent', description: 'Freeze 30-day window and start' },
    { title: 'Start fresh', value: 'start:fresh', description: 'Skip historical sessions' },
  ]
  if (cursor && cursor.status === 'idle') {
    options.unshift({
      title: 'Run next batch',
      value: 'step',
      description: `Processed ${cursor.processedSessions}, skipped ${cursor.skippedSessions}, facts ${cursor.importedFacts}`,
    })
    options.push({ title: 'Pause import', value: 'pause', description: 'Pause cursor progress' })
  } else if (cursor && cursor.status === 'paused') {
    options.unshift({
      title: 'Resume import',
      value: 'resume',
      description: `Paused at ${cursor.processedSessions} processed`,
    })
  }

  const choice = await ctx.ui.dialog.select<string>({
    title: 'Historical import',
    options,
  })
  if (!choice || signal.aborted || !isSameLocation()) return

  if (choice === 'step') {
    const res = await client.request<{ status: string; deferred: boolean }>('bootstrap.step', {
      scopeKind: 'project',
      maxSessions: 5,
    }, signal)
    if (signal.aborted || !isSameLocation()) return
    if (!res.ok) ctx.ui.toast.show({ message: 'Import unavailable' })
    else if (res.data.status === 'completed') ctx.ui.toast.show({ message: 'Import completed', variant: 'success' })
    else ctx.ui.toast.show({ message: 'Import batch done', variant: 'success' })
    return
  }

  const payload = choice === 'start:recent'
    ? { type: 'bootstrap.start', scopeKind: 'project', mode: 'recent' }
    : choice === 'start:fresh'
      ? { type: 'bootstrap.start', scopeKind: 'project', mode: 'fresh' }
      : choice === 'pause'
        ? { type: 'bootstrap.pause', scopeKind: 'project' }
        : { type: 'bootstrap.resume', scopeKind: 'project' }

  const prev = await client.request<PreviewData>('preview', payload, signal)
  if (!prev.ok) return
  const outcome = await confirmAndCommit(prev.data)
  if (signal.aborted || !isSameLocation() || outcome !== 'committed') return
  if (choice === 'pause') {
    ctx.ui.toast.show({ message: 'Import paused' })
  } else if (choice === 'start:fresh') {
    ctx.ui.toast.show({ message: 'Import skipped (fresh)', variant: 'success' })
  } else {
    ctx.ui.toast.show({ message: 'Import ready', variant: 'success' })
  }
}
