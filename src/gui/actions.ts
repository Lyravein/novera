import type { Context } from '@opencode/plugin/gui'
import type { OpenCodeClient } from '@opencode/client/promise'
import { doctor, health, novera } from '../rpc.js'
import { isPrivateCommand, NOVERA_COMMANDS, type NoveraCommandName } from '../ui/commands.js'
import { NoveraControlIpc } from './ipc.js'

export type DesktopTarget = {
  readonly serverId: string
  readonly directory: string
  readonly client: OpenCodeClient
  readonly sessionId?: string
}

type PreviewData = {
  readonly planId: string
  readonly planHash: string
  readonly scopeKind: 'project' | 'global'
  readonly action: string
  readonly summary: string
  readonly consequences: string
}

type MemoryItem = {
  readonly id: number
  readonly fact: string
  readonly revision: number
  readonly body: string
  readonly kind: string
  readonly origin: string
}

type GrantItem = {
  readonly id: string
  readonly purpose: string
  readonly destination: string
  readonly dataClasses: readonly string[]
  readonly historical: boolean
}

type CheckpointItem = {
  readonly id: string
  readonly status: string
  readonly worktree: string
  readonly goal: string
  readonly currentState: string
  readonly resumed: boolean
}

type LearningReadData = {
  readonly settings: {
    readonly inferenceMode: 'auto' | 'custom' | 'local' | 'offline'
    readonly customModel: string | null
    readonly paused: boolean
    readonly localOnlyDisclosure: boolean
  }
  readonly counts: {
    readonly episodes: number
    readonly candidateProcedures: number
    readonly activeProcedures: number
    readonly quarantinedProcedures: number
    readonly queuedJobs: number
  }
  readonly procedures: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly status: string
    readonly verifiedTasks: number
    readonly reuseSuccesses: number
    readonly reuseFailures: number
  }>
}

type SkillsReadData = {
  readonly settings: { readonly evolutionMode: 'automatic' | 'semi-automatic' | 'manual' }
  readonly skills: ReadonlyArray<{
    readonly skillId: string
    readonly status: string
    readonly activeVersion: number | null
    readonly latestVersion?: { readonly version: number; readonly status: string }
  }>
  readonly companions: ReadonlyArray<{
    readonly targetSkillId: string
    readonly status: string
    readonly guidance: string
  }>
}

type StatsReadData = {
  readonly counts: {
    readonly memories: number
    readonly activeGrants: number
    readonly openCheckpoints: number
    readonly episodes: number
    readonly activeProcedures: number
    readonly activeSkills: number
    readonly companions: number
  }
  readonly retrieval: {
    readonly sampleCount: number
    readonly injectedCount: number
    readonly p50LatencyMs: number
    readonly p95LatencyMs: number
    readonly avgEstimatedTokens: number
    readonly unknownOutcomes: number
    readonly dailyTrends: ReadonlyArray<{
      readonly day: string
      readonly samples: number
      readonly injected: number
      readonly avgLatencyMs: number
    }>
  }
  readonly graphify: { readonly available: boolean; readonly reason: string; readonly nodeCount: number }
  readonly platform: { readonly currentTarget: string; readonly supportLevel: string }
  readonly reportText: string
}

/** Resolves the active session/server target for Desktop RPC and local IPC calls. */
export function getActiveTarget(ctx: Context): DesktopTarget | undefined {
  const current = ctx.sessions.current()
  if (current?.location?.directory) {
    return {
      serverId: current.server.id,
      directory: current.location.directory,
      client: current.server.client,
      sessionId: current.id,
    }
  }
  const listed = ctx.sessions.list().find((s) => Boolean(s.location?.directory))
  if (listed?.location?.directory) {
    return {
      serverId: listed.server.id,
      directory: listed.location.directory,
      client: listed.server.client,
      sessionId: listed.id,
    }
  }
  return undefined
}

export async function probeControl(
  ctx: Context,
  target: Pick<DesktopTarget, 'serverId' | 'directory'>,
  signal?: AbortSignal,
): Promise<{ available: boolean; reason: string }> {
  try {
    return await ctx.main(NoveraControlIpc).probe(
      { serverId: target.serverId, directory: target.directory },
      { signal: signal ?? ctx.signal },
    )
  } catch {
    return { available: false, reason: 'main-ipc-unavailable' }
  }
}

export async function callControl<T = unknown>(
  ctx: Context,
  target: Pick<DesktopTarget, 'serverId' | 'directory'>,
  op: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<{ ok: true; data: T } | { ok: false; code: string }> {
  try {
    const res = await ctx.main(NoveraControlIpc).request(
      {
        serverId: target.serverId,
        directory: target.directory,
        op,
        payloadJson: JSON.stringify(payload),
      },
      { signal: signal ?? ctx.signal },
    )
    if (!res.ok) return { ok: false, code: res.code }
    return { ok: true, data: JSON.parse(res.dataJson) as T }
  } catch {
    return { ok: false, code: 'unavailable' }
  }
}

export async function confirmAndCommitDesktop(
  ctx: Context,
  target: Pick<DesktopTarget, 'serverId' | 'directory'>,
  preview: PreviewData,
  danger = false,
): Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'> {
  const confirmed = await ctx.dialogs.confirm({
    title: 'Confirm Novera action',
    description: `${preview.summary}\n${preview.consequences}`,
    confirm: 'Confirm',
    cancel: 'Cancel',
    danger,
  })
  if (!confirmed) {
    await callControl(ctx, target, 'cancel', { planId: preview.planId })
    return 'cancelled'
  }
  const res = await callControl(ctx, target, 'commit', {
    planId: preview.planId,
    planHash: preview.planHash,
  })
  if (res.ok) return 'committed'
  return res.code === 'stale' ? 'stale' : 'unavailable'
}

async function selectScopeDesktop(
  ctx: Context,
): Promise<{ scopeKind: 'project' | 'global'; allowGlobal?: boolean } | undefined> {
  const choice = await ctx.dialogs.select<'project' | 'global'>({
    title: 'Select memory scope',
    options: [
      { title: 'Project memories', value: 'project', description: 'Scoped to the current project' },
      { title: 'Global memories', value: 'global', description: 'Separate explicit global scope' },
    ],
  })
  if (choice === 'project') return { scopeKind: 'project' }
  if (choice === 'global') return { scopeKind: 'global', allowGlobal: true }
  return undefined
}

async function runHealthDesktop(ctx: Context, command: '' | 'status' | 'doctor'): Promise<void> {
  const target = getActiveTarget(ctx)
  const location = target ? { directory: target.directory } : undefined
  const rpcClient = (target?.client ?? ctx.client).rpc(novera)
  try {
    if (command === 'doctor') {
      const result = doctor.parse(await rpcClient.doctorSummary({}, { location, signal: ctx.signal }))
      if (result.finding !== 'ok') {
        ctx.toast.show({ title: `Novera: ${result.finding}; locked`, variant: 'error' })
        return
      }
      const probe = target ? await probeControl(ctx, target) : { available: false, reason: 'no-session' }
      const localOk = result.controls === 'local-only' && probe.available
      ctx.toast.show({
        title: `Novera: DB ready; ${localOk ? 'local-only' : 'locked'}`,
        variant: 'success',
      })
      return
    }

    const result = health.parse(await rpcClient.status({}, { location, signal: ctx.signal }))
    ctx.toast.show({
      title: `Novera ${result.version}: server ${result.server}, storage ${result.storage}`,
      variant: 'success',
    })
  } catch {
    ctx.toast.show({ title: 'Novera server unavailable', variant: 'error' })
  }
}

export async function runRememberFlow(ctx: Context, target: DesktopTarget): Promise<boolean> {
  const body = await ctx.dialogs.prompt({
    title: 'Remember (project)',
    placeholder: 'Enter a concise preference or project note...',
  })
  if (!body) return false
  const prev = await callControl<PreviewData>(ctx, target, 'preview', {
    type: 'remember',
    scopeKind: 'project',
    kind: 'note',
    body,
  })
  if (!prev.ok) {
    ctx.toast.show({
      title: prev.code === 'rejected' ? 'Memory rejected by privacy filter' : 'Private controls unavailable',
      variant: 'error',
    })
    return false
  }
  const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
  if (outcome === 'committed') {
    ctx.toast.show({ title: 'Memory saved', variant: 'success' })
    return true
  }
  if (outcome === 'stale') ctx.toast.show({ title: 'Memory changed before confirm; retry', variant: 'error' })
  return false
}

async function runPrivateDesktop(ctx: Context, command: string, target: DesktopTarget): Promise<void> {
  const probe = await probeControl(ctx, target)
  if (!probe.available) {
    ctx.toast.show({
      title: 'Private controls locked',
      description: 'Local owner desktop sidecar session required.',
      variant: 'error',
    })
    return
  }

  if (command === 'stats' || command === 'report') {
    const res = await callControl<StatsReadData>(ctx, target, 'read.stats', { scopeKind: 'project' })
    if (!res.ok) return
    const d = res.data
    if (command === 'report') {
      await ctx.dialogs.alert({ title: 'Novera diagnostic report', description: d.reportText })
      return
    }
    const r = d.retrieval
    const trends = r.dailyTrends.length > 0
      ? r.dailyTrends.slice(0, 3).map((t) => `${t.day}: ${t.injected}/${t.samples} (${t.avgLatencyMs}ms)`).join('\n')
      : 'No samples yet'
    await ctx.dialogs.alert({
      title: 'Novera stats',
      description: [
        `Samples: ${r.sampleCount} | Injected: ${r.injectedCount} | Unknown outcomes: ${r.unknownOutcomes}`,
        `Latency: p50=${r.p50LatencyMs}ms p95=${r.p95LatencyMs}ms | Avg tokens: ${r.avgEstimatedTokens}`,
        `Store: ${d.counts.memories} mem, ${d.counts.activeProcedures} procs, ${d.counts.activeSkills} skills`,
        `Graphify: ${d.graphify.available ? `${d.graphify.nodeCount} nodes` : d.graphify.reason} | Host: ${d.platform.currentTarget} (${d.platform.supportLevel})`,
        `Recent days:\n${trends}`,
      ].join('\n'),
    })
    return
  }

  if (command === 'remember') {
    await runRememberFlow(ctx, target)
    return
  }

  if (command === 'handoff') {
    const goal = await ctx.dialogs.prompt({
      title: 'Handoff goal',
      placeholder: 'What is this task trying to achieve?',
    })
    if (!goal) return
    const currentState = await ctx.dialogs.prompt({
      title: 'Current verified progress',
      placeholder: 'What is done and what remains?',
    })
    if (!currentState) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'checkpoint.save',
      scopeKind: 'project',
      sessionId: target.sessionId,
      status: 'open',
      goal,
      currentState,
    })
    if (!prev.ok) {
      ctx.toast.show({
        title: prev.code === 'rejected' ? 'Handoff rejected by privacy filter' : 'Private controls unavailable',
        variant: 'error',
      })
      return
    }
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Handoff saved', variant: 'success' })
    return
  }

  if (command === 'resume') {
    const listed = await callControl<{ checkpoints: CheckpointItem[] }>(ctx, target, 'read.checkpoints', {
      scopeKind: 'project',
      includeCompleted: false,
      limit: 20,
    })
    if (!listed.ok) return
    if (listed.data.checkpoints.length === 0) {
      ctx.toast.show({ title: 'No open handoff checkpoints in this worktree' })
      return
    }
    const selectedId = await ctx.dialogs.select<string>({
      title: 'Select handoff checkpoint',
      options: listed.data.checkpoints.map((cp) => ({
        title: cp.goal.slice(0, 72),
        value: cp.id,
        description: `${cp.status}${cp.resumed ? ' (active)' : ''} | ${cp.currentState.slice(0, 52)}`,
      })),
    })
    if (!selectedId) return
    const action = await ctx.dialogs.select<'checkpoint.resume' | 'checkpoint.complete'>({
      title: 'Handoff action',
      options: [
        { title: 'Resume handoff', value: 'checkpoint.resume', description: 'Use in next model request' },
        { title: 'Mark completed', value: 'checkpoint.complete', description: 'Retire after 30 days' },
      ],
    })
    if (!action) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: action,
      scopeKind: 'project',
      checkpointId: selectedId,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') {
      ctx.toast.show({
        title: action === 'checkpoint.resume' ? 'Handoff resumed' : 'Handoff completed',
        variant: 'success',
      })
    }
    return
  }

  if (command === 'import') {
    const choice = await ctx.dialogs.select<string>({
      title: 'Historical import (30-day default)',
      options: [
        { title: 'Start recent 30-day import', value: 'start' },
        { title: 'Step import batch', value: 'step' },
        { title: 'Pause import', value: 'pause' },
        { title: 'Resume import', value: 'resume' },
      ],
    })
    if (!choice) return
    if (choice === 'step') {
      const res = await callControl<{ processedInBatch: number }>(ctx, target, 'bootstrap.step', {
        scopeKind: 'project',
        maxSessions: 5,
      })
      if (res.ok) ctx.toast.show({ title: `Processed ${res.data.processedInBatch} session(s)`, variant: 'success' })
      return
    }
    const actionType = choice === 'start' ? 'bootstrap.start' : choice === 'pause' ? 'bootstrap.pause' : 'bootstrap.resume'
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: actionType,
      scopeKind: 'project',
      ...(actionType === 'bootstrap.start' ? { mode: 'recent' } : {}),
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Import updated', variant: 'success' })
    return
  }

  if (command === 'reflect') {
    const res = await callControl<{
      processed: number
      completed: number
      deferred: number
      cancelled: number
      modelCalls?: number
    }>(
      ctx,
      target,
      'learning.reflect',
      { scopeKind: 'project', maxJobs: 3 },
    )
    if (!res.ok) return
    ctx.toast.show({
      title: `Reflected ${res.data.processed} job(s)`,
      description: `Completed ${res.data.completed}, deferred ${res.data.deferred}, cancelled ${res.data.cancelled}`,
      variant: 'success',
    })
    return
  }

  if (command === 'learn') {
    const data = await callControl<LearningReadData>(ctx, target, 'read.learning', { scopeKind: 'project' })
    if (!data.ok || data.data.procedures.length === 0) {
      ctx.toast.show({ title: 'No learned procedures yet' })
      return
    }
    const procId = await ctx.dialogs.select<string>({
      title: `Learned procedures (${data.data.procedures.length})`,
      options: data.data.procedures.map((p) => ({
        title: `${p.title} [${p.status}]`,
        value: p.id,
        description: `tasks:${p.verifiedTasks} ok:${p.reuseSuccesses} fail:${p.reuseFailures}`,
      })),
    })
    if (!procId) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'procedure.invalidate',
      scopeKind: 'project',
      procedureId: procId,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, true)
    if (outcome === 'committed') ctx.toast.show({ title: 'Procedure invalidated', variant: 'success' })
    return
  }

  if (command === 'skills') {
    const data = await callControl<SkillsReadData>(ctx, target, 'read.skills', {
      scopeKind: 'project',
      includeDisabled: true,
    })
    if (!data.ok) return
    const choice = await ctx.dialogs.select<string>({
      title: `Skills (mode: ${data.data.settings.evolutionMode})`,
      options: [
        { title: 'Change evolution mode', value: 'mode' },
        { title: `Inspect learned skills (${data.data.skills.length})`, value: 'skills' },
        { title: `Inspect manual companions (${data.data.companions.length})`, value: 'companions' },
      ],
    })
    if (!choice) return
    if (choice === 'mode') {
      const mode = await ctx.dialogs.select<'automatic' | 'semi-automatic' | 'manual'>({
        title: 'Skill evolution mode',
        options: [
          { title: 'automatic', value: 'automatic', description: 'Auto-promote validated skills' },
          { title: 'semi-automatic', value: 'semi-automatic', description: 'Stage drafts for approval' },
          { title: 'manual', value: 'manual', description: 'Explicit promotion only' },
        ],
      })
      if (!mode) return
      const prev = await callControl<PreviewData>(ctx, target, 'preview', {
        type: 'skill.settings',
        scopeKind: 'project',
        evolutionMode: mode,
      })
      if (!prev.ok) return
      const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
      if (outcome === 'committed') ctx.toast.show({ title: 'Skill mode updated', variant: 'success' })
      return
    }
    if (choice === 'skills') {
      if (data.data.skills.length === 0) {
        ctx.toast.show({ title: 'No learned skills in this project' })
        return
      }
      const selected = await ctx.dialogs.select<SkillsReadData['skills'][number]>({
        title: 'Learned skills',
        options: data.data.skills.map((s) => ({
          title: `${s.skillId} [${s.status}]`,
          value: s,
          description: `active: v${s.activeVersion ?? '-'} | latest: v${s.latestVersion?.version ?? '-'}`,
        })),
      })
      if (!selected) return
      await ctx.dialogs.alert({
        title: selected.skillId,
        description: `Status: ${selected.status}\nActive: v${selected.activeVersion ?? '-'}\nLatest: v${selected.latestVersion?.version ?? '-'}`,
      })
      return
    }
    if (data.data.companions.length === 0) {
      ctx.toast.show({ title: 'No manual skill companions' })
      return
    }
    const comp = await ctx.dialogs.select<SkillsReadData['companions'][number]>({
      title: 'Manual skill companions',
      options: data.data.companions.map((c) => ({
        title: `${c.targetSkillId} [${c.status}]`,
        value: c,
        description: c.guidance.slice(0, 64),
      })),
    })
    if (!comp) return
    await ctx.dialogs.alert({ title: comp.targetSkillId, description: `${comp.status}: ${comp.guidance}` })
    return
  }

  if (command === 'backup' || command === 'export') {
    const scope = await selectScopeDesktop(ctx)
    if (!scope) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', { type: 'backup.export', ...scope })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Backup saved', variant: 'success' })
    return
  }

  if (command === 'backups' || command === 'restore') {
    const listed = await callControl<{
      backups: ReadonlyArray<{ name: string; size: number; mtimeMs: number }>
    }>(ctx, target, 'read.backups', {})
    if (!listed.ok) return
    if (listed.data.backups.length === 0) {
      ctx.toast.show({ title: 'No local backup archives found' })
      return
    }
    const archiveName = await ctx.dialogs.select<string>({
      title: command === 'backups' ? 'Local backups' : 'Select backup to restore',
      options: listed.data.backups.map((b) => ({
        title: b.name,
        value: b.name,
        description: `${b.size} bytes`,
      })),
    })
    if (!archiveName || command === 'backups') return
    const scope = await selectScopeDesktop(ctx)
    if (!scope) return
    const mode = await ctx.dialogs.select<'merge' | 'selective' | 'replace'>({
      title: 'Restore mode',
      options: [
        { title: 'merge (default)', value: 'merge' },
        { title: 'selective (notes & facts)', value: 'selective' },
        { title: 'replace (overwrite active scope)', value: 'replace' },
      ],
    })
    if (!mode) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'backup.restore',
      ...scope,
      archiveName,
      mode,
      ...(mode === 'selective' ? { kinds: ['note', 'fact'] } : {}),
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, mode === 'replace')
    if (outcome === 'committed') ctx.toast.show({ title: 'Backup restored', variant: 'success' })
    return
  }

  const scope = await selectScopeDesktop(ctx)
  if (!scope) return

  if (command === 'grants') {
    const listed = await callControl<{ grants: GrantItem[] }>(ctx, target, 'read.grants', scope)
    if (!listed.ok) return
    if (listed.data.grants.length === 0) {
      ctx.toast.show({ title: `No active disclosure grants in ${scope.scopeKind} scope` })
      return
    }
    const grantId = await ctx.dialogs.select<string>({
      title: `Disclosure grants (${scope.scopeKind})`,
      options: listed.data.grants.map((g) => ({
        title: `${g.purpose} -> ${g.destination}`,
        value: g.id,
        description: `${g.dataClasses.join(', ')}${g.historical ? ' (historical)' : ''}`,
      })),
    })
    if (!grantId) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'grant.revoke',
      ...scope,
      grantId,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, true)
    if (outcome === 'committed') ctx.toast.show({ title: 'Grant revoked', variant: 'success' })
    return
  }

  const listed = await callControl<{ items: MemoryItem[]; total: number }>(ctx, target, 'read.list', {
    ...scope,
    limit: 50,
    offset: 0,
  })
  if (!listed.ok) return
  if (listed.data.items.length === 0) {
    ctx.toast.show({ title: `No memories in ${scope.scopeKind} scope` })
    return
  }
  const selected = await ctx.dialogs.select<MemoryItem>({
    title: `Memories (${scope.scopeKind}, ${listed.data.total})`,
    options: listed.data.items.map((item) => ({
      title: item.body.slice(0, 72),
      value: item,
      description: `${item.kind} | rev ${item.revision} | ${item.origin}`,
    })),
  })
  if (!selected) return

  if (command === 'memory') {
    await ctx.dialogs.alert({
      title: `${selected.kind} (rev ${selected.revision})`,
      description: selected.body,
    })
    return
  }

  if (command === 'edit') {
    const updated = await ctx.dialogs.prompt({ title: 'Edit memory', value: selected.body })
    if (!updated) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'edit',
      ...scope,
      fact: selected.fact,
      body: updated,
    })
    if (!prev.ok) {
      ctx.toast.show({
        title: prev.code === 'rejected' ? 'Memory rejected by privacy filter' : 'Private controls unavailable',
        variant: 'error',
      })
      return
    }
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Memory updated', variant: 'success' })
    return
  }

  if (command === 'forget') {
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'forget',
      ...scope,
      fact: selected.fact,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, true)
    if (outcome === 'committed') ctx.toast.show({ title: 'Memory forgotten', variant: 'success' })
  }
}

/** Dispatches a /novera subcommand in OpenCode Desktop. */
export async function runDesktopCommand(ctx: Context, rawInput?: string): Promise<void> {
  const command = (rawInput ?? '').trim()

  if (command === 'help') {
    const picked = await ctx.dialogs.select<NoveraCommandName>({
      title: 'Novera commands',
      placeholder: 'Filter /novera subcommands...',
      options: NOVERA_COMMANDS.filter((c) => c.name !== 'help').map((c) => ({
        title: `/novera ${c.name}`,
        value: c.name,
        description: c.description,
        group: c.category,
      })),
    })
    if (picked) await runDesktopCommand(ctx, picked)
    return
  }

  if (command === 'panel') {
    const session = ctx.sessions.current()
    if (!session) {
      ctx.toast.show({ title: 'Open a session to toggle the Novera side panel' })
      return
    }
    ctx.layout.toggle(`${ctx.id}:main`, session)
    return
  }

  if (command === 'settings') {
    ctx.layout.settings(ctx.id)
    return
  }

  if (command === '' || command === 'status' || command === 'doctor') {
    await runHealthDesktop(ctx, command)
    return
  }

  if (!isPrivateCommand(command)) {
    ctx.toast.show({
      title: 'Novera',
      description: 'Usage: /novera <subcommand> (try /novera help)',
    })
    return
  }

  const target = getActiveTarget(ctx)
  if (!target) {
    ctx.toast.show({ title: 'Open a project session first' })
    return
  }
  await runPrivateDesktop(ctx, command, target)
}
