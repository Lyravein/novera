import type { Context } from '@opencode/plugin/gui'
import {
  callControl,
  confirmAndCommitDesktop,
  selectScopeDesktop,
  type DesktopTarget,
  type PreviewData,
} from './control-client.js'

type CheckpointItem = {
  readonly id: string
  readonly status: string
  readonly worktree: string
  readonly goal: string
  readonly currentState: string
  readonly resumed: boolean
}

type ProjectCandidateItem = {
  readonly id: string
  readonly directory: string
  readonly existsOnDisk: boolean
  readonly memoryCount: number
  readonly procedureCount: number
  readonly skillCount: number
}

type LearningReadData = {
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
    readonly activeProcedures: number
    readonly activeSkills: number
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

/** Handles continuity, relink, learning, skills, backup, and stats commands for Desktop GUI. */
export async function runDomainDesktopCommand(
  ctx: Context,
  command: string,
  target: DesktopTarget,
): Promise<boolean> {
  if (command === 'stats' || command === 'report') {
    const res = await callControl<StatsReadData>(ctx, target, 'read.stats', { scopeKind: 'project' })
    if (!res.ok) return true
    const d = res.data
    if (command === 'report') {
      await ctx.dialogs.alert({ title: 'Novera diagnostic report', description: d.reportText })
      return true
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
    return true
  }

  if (command === 'handoff') {
    const goal = await ctx.dialogs.prompt({
      title: 'Handoff goal',
      placeholder: 'What is this task trying to achieve?',
    })
    if (!goal) return true
    const currentState = await ctx.dialogs.prompt({
      title: 'Current verified progress',
      placeholder: 'What is done and what remains?',
    })
    if (!currentState) return true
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
      return true
    }
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Handoff saved', variant: 'success' })
    return true
  }

  if (command === 'resume') {
    const listed = await callControl<{ checkpoints: CheckpointItem[] }>(ctx, target, 'read.checkpoints', {
      scopeKind: 'project',
      includeCompleted: false,
      limit: 20,
    })
    if (!listed.ok) return true
    if (listed.data.checkpoints.length === 0) {
      ctx.toast.show({ title: 'No open handoff checkpoints in this worktree' })
      return true
    }
    const selectedId = await ctx.dialogs.select<string>({
      title: 'Select handoff checkpoint',
      options: listed.data.checkpoints.map((cp) => ({
        title: cp.goal.slice(0, 72),
        value: cp.id,
        description: `${cp.status}${cp.resumed ? ' (active)' : ''} | ${cp.currentState.slice(0, 52)}`,
      })),
    })
    if (!selectedId) return true
    const action = await ctx.dialogs.select<'checkpoint.resume' | 'checkpoint.complete'>({
      title: 'Handoff action',
      options: [
        { title: 'Resume handoff', value: 'checkpoint.resume', description: 'Use in next model request' },
        { title: 'Mark completed', value: 'checkpoint.complete', description: 'Retire after 30 days' },
      ],
    })
    if (!action) return true
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: action,
      scopeKind: 'project',
      checkpointId: selectedId,
    })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') {
      ctx.toast.show({
        title: action === 'checkpoint.resume' ? 'Handoff resumed' : 'Handoff completed',
        variant: 'success',
      })
    }
    return true
  }

  if (command === 'relink') {
    const listed = await callControl<{ projects: ProjectCandidateItem[] }>(ctx, target, 'read.projects', {
      scopeKind: 'project',
    })
    if (!listed.ok) return true
    if (listed.data.projects.length === 0) {
      ctx.toast.show({ title: 'No other project scopes with data to relink' })
      return true
    }
    const sourceScopeId = await ctx.dialogs.select<string>({
      title: 'Relink from previous project scope',
      options: listed.data.projects.map((p) => ({
        title: `${p.existsOnDisk ? '[exists]' : '[moved]'} ${p.directory}`,
        value: p.id,
        description: `${p.memoryCount} mem, ${p.procedureCount} procs, ${p.skillCount} skills`,
      })),
    })
    if (!sourceScopeId) return true
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'project.relink',
      scopeKind: 'project',
      sourceScopeId,
    })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Project scope relinked', variant: 'success' })
    else if (outcome === 'stale') ctx.toast.show({ title: 'Project scope changed; retry', variant: 'error' })
    return true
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
    if (!choice) return true
    if (choice === 'step') {
      const res = await callControl<{ processedInBatch: number }>(ctx, target, 'bootstrap.step', {
        scopeKind: 'project',
        maxSessions: 5,
      })
      if (res.ok) ctx.toast.show({ title: `Processed ${res.data.processedInBatch} session(s)`, variant: 'success' })
      return true
    }
    const actionType = choice === 'start' ? 'bootstrap.start' : choice === 'pause' ? 'bootstrap.pause' : 'bootstrap.resume'
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: actionType,
      scopeKind: 'project',
      ...(actionType === 'bootstrap.start' ? { mode: 'recent' } : {}),
    })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Import updated', variant: 'success' })
    return true
  }

  if (command === 'reflect') {
    const res = await callControl<{
      processed: number
      completed: number
      deferred: number
      cancelled: number
    }>(
      ctx,
      target,
      'learning.reflect',
      { scopeKind: 'project', maxJobs: 3 },
    )
    if (!res.ok) return true
    ctx.toast.show({
      title: `Reflected ${res.data.processed} job(s)`,
      description: `Completed ${res.data.completed}, deferred ${res.data.deferred}, cancelled ${res.data.cancelled}`,
      variant: 'success',
    })
    return true
  }

  if (command === 'learn') {
    const data = await callControl<LearningReadData>(ctx, target, 'read.learning', { scopeKind: 'project' })
    if (!data.ok || data.data.procedures.length === 0) {
      ctx.toast.show({ title: 'No learned procedures yet' })
      return true
    }
    const procId = await ctx.dialogs.select<string>({
      title: `Learned procedures (${data.data.procedures.length})`,
      options: data.data.procedures.map((p) => ({
        title: `${p.title} [${p.status}]`,
        value: p.id,
        description: `tasks:${p.verifiedTasks} ok:${p.reuseSuccesses} fail:${p.reuseFailures}`,
      })),
    })
    if (!procId) return true
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'procedure.invalidate',
      scopeKind: 'project',
      procedureId: procId,
    })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, true)
    if (outcome === 'committed') ctx.toast.show({ title: 'Procedure invalidated', variant: 'success' })
    return true
  }

  if (command === 'skills') {
    const data = await callControl<SkillsReadData>(ctx, target, 'read.skills', {
      scopeKind: 'project',
      includeDisabled: true,
    })
    if (!data.ok) return true
    const choice = await ctx.dialogs.select<string>({
      title: `Skills (mode: ${data.data.settings.evolutionMode})`,
      options: [
        { title: 'Change evolution mode', value: 'mode' },
        { title: `Inspect learned skills (${data.data.skills.length})`, value: 'skills' },
        { title: `Inspect manual companions (${data.data.companions.length})`, value: 'companions' },
      ],
    })
    if (!choice) return true
    if (choice === 'mode') {
      const mode = await ctx.dialogs.select<'automatic' | 'semi-automatic' | 'manual'>({
        title: 'Skill evolution mode',
        options: [
          { title: 'automatic', value: 'automatic', description: 'Auto-promote validated skills' },
          { title: 'semi-automatic', value: 'semi-automatic', description: 'Stage drafts for approval' },
          { title: 'manual', value: 'manual', description: 'Explicit promotion only' },
        ],
      })
      if (!mode) return true
      const prev = await callControl<PreviewData>(ctx, target, 'preview', {
        type: 'skill.settings',
        scopeKind: 'project',
        evolutionMode: mode,
      })
      if (!prev.ok) return true
      const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
      if (outcome === 'committed') ctx.toast.show({ title: 'Skill mode updated', variant: 'success' })
      return true
    }
    if (choice === 'skills') {
      if (data.data.skills.length === 0) {
        ctx.toast.show({ title: 'No learned skills in this project' })
        return true
      }
      const selected = await ctx.dialogs.select<SkillsReadData['skills'][number]>({
        title: 'Learned skills',
        options: data.data.skills.map((s) => ({
          title: `${s.skillId} [${s.status}]`,
          value: s,
          description: `active: v${s.activeVersion ?? '-'} | latest: v${s.latestVersion?.version ?? '-'}`,
        })),
      })
      if (!selected) return true
      await ctx.dialogs.alert({
        title: selected.skillId,
        description: `Status: ${selected.status}\nActive: v${selected.activeVersion ?? '-'}\nLatest: v${selected.latestVersion?.version ?? '-'}`,
      })
      return true
    }
    if (data.data.companions.length === 0) {
      ctx.toast.show({ title: 'No manual skill companions' })
      return true
    }
    const comp = await ctx.dialogs.select<SkillsReadData['companions'][number]>({
      title: 'Manual skill companions',
      options: data.data.companions.map((c) => ({
        title: `${c.targetSkillId} [${c.status}]`,
        value: c,
        description: c.guidance.slice(0, 64),
      })),
    })
    if (!comp) return true
    await ctx.dialogs.alert({ title: comp.targetSkillId, description: `${comp.status}: ${comp.guidance}` })
    return true
  }

  if (command === 'backup' || command === 'export') {
    const scope = await selectScopeDesktop(ctx)
    if (!scope) return true
    const prev = await callControl<PreviewData>(ctx, target, 'preview', { type: 'backup.export', ...scope })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Backup saved', variant: 'success' })
    return true
  }

  if (command === 'backups' || command === 'restore') {
    const listed = await callControl<{
      backups: ReadonlyArray<{ name: string; size: number; mtimeMs: number }>
    }>(ctx, target, 'read.backups', {})
    if (!listed.ok) return true
    if (listed.data.backups.length === 0) {
      ctx.toast.show({ title: 'No local backup archives found' })
      return true
    }
    const archiveName = await ctx.dialogs.select<string>({
      title: command === 'backups' ? 'Local backups' : 'Select backup to restore',
      options: listed.data.backups.map((b) => ({
        title: b.name,
        value: b.name,
        description: `${b.size} bytes`,
      })),
    })
    if (!archiveName || command === 'backups') return true
    const scope = await selectScopeDesktop(ctx)
    if (!scope) return true
    const mode = await ctx.dialogs.select<'merge' | 'selective' | 'replace'>({
      title: 'Restore mode',
      options: [
        { title: 'merge (default)', value: 'merge' },
        { title: 'selective (notes & facts)', value: 'selective' },
        { title: 'replace (overwrite active scope)', value: 'replace' },
      ],
    })
    if (!mode) return true
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'backup.restore',
      ...scope,
      archiveName,
      mode,
      ...(mode === 'selective' ? { kinds: ['note', 'fact'] } : {}),
    })
    if (!prev.ok) return true
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data, mode === 'replace')
    if (outcome === 'committed') ctx.toast.show({ title: 'Backup restored', variant: 'success' })
    return true
  }

  return false
}
