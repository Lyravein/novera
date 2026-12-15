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

type SkillsReadData = {
  settings: { evolutionMode: 'automatic' | 'semi-automatic' | 'manual' }
  skills: Array<{
    skillId: string
    name: string
    status: string
    activeVersion: number | null
    latestVersion?: { version: number; status: string }
  }>
  companions: Array<{
    targetSkillId: string
    status: string
    guidance: string
  }>
  manualSkillIds: string[]
}

export async function runSkillsCommand(deps: {
  ctx: TuiContext
  client: LocalControlClient
  signal: AbortSignal
  isSameLocation: () => boolean
  confirmAndCommit: (preview: PreviewData) => Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'>
}): Promise<void> {
  const { ctx, client, signal, isSameLocation, confirmAndCommit } = deps

  const readRes = await client.request<SkillsReadData>('read.skills', {
    scopeKind: 'project',
    includeDisabled: true,
  }, signal)
  if (!readRes.ok || signal.aborted || !isSameLocation()) return
  const data = readRes.data

  const choice = await ctx.ui.dialog.select<string>({
    title: 'Learned skills',
    options: [
      {
        title: 'Evolution mode',
        value: 'mode',
        description: `Current: ${data.settings.evolutionMode}`,
      },
      {
        title: 'Manage learned skill',
        value: 'skill',
        description: `${data.skills.length} learned skills tracked`,
      },
      {
        title: 'Manage companion guidance',
        value: 'companion',
        description: `${data.companions.length} companions tracked`,
      },
    ],
  })
  if (!choice || signal.aborted || !isSameLocation()) return

  if (choice === 'mode') {
    const mode = await ctx.ui.dialog.select<'automatic' | 'semi-automatic' | 'manual'>({
      title: 'Select evolution mode',
      options: [
        { title: 'automatic', value: 'automatic', description: 'Validate and publish active skills immediately' },
        { title: 'semi-automatic', value: 'semi-automatic', description: 'Stage drafts for explicit promotion' },
        { title: 'manual', value: 'manual', description: 'Act only on explicit request' },
      ],
    })
    if (!mode || signal.aborted || !isSameLocation()) return
    const prev = await client.request<PreviewData>('preview', {
      type: 'skill.settings',
      scopeKind: 'project',
      evolutionMode: mode,
    }, signal)
    if (!prev.ok) return
    const outcome = await confirmAndCommit(prev.data)
    if (!signal.aborted && isSameLocation() && outcome === 'committed') {
      ctx.ui.toast.show({ message: 'Skill mode updated', variant: 'success' })
    }
    return
  }

  if (choice === 'skill') {
    if (data.skills.length === 0) {
      ctx.ui.toast.show({ message: 'No learned skills yet' })
      return
    }
    const selected = await ctx.ui.dialog.select<SkillsReadData['skills'][number]>({
      title: 'Select learned skill',
      options: data.skills.map((s) => ({
        title: s.skillId,
        value: s,
        description: `${s.status} | active v${s.activeVersion ?? '-'} | latest v${s.latestVersion?.version ?? '-'}`,
      })),
    })
    if (!selected || signal.aborted || !isSameLocation()) return

    const actOpts: Array<{ title: string; value: string; description: string }> = []
    if (selected.latestVersion && selected.latestVersion.status === 'draft') {
      actOpts.push({
        title: `Promote v${selected.latestVersion.version}`,
        value: 'promote',
        description: 'Activate staged draft',
      })
    }
    if (selected.status === 'active') {
      actOpts.push({ title: 'Rollback version', value: 'rollback', description: 'Restore previous version or disable' })
      actOpts.push({ title: 'Disable skill', value: 'disable', description: 'Remove from active discovery' })
    }
    if (actOpts.length === 0) {
      await ctx.ui.dialog.alert({ title: selected.skillId, message: `Status: ${selected.status}` })
      return
    }
    const act = await ctx.ui.dialog.select<string>({ title: selected.skillId, options: actOpts })
    if (!act || signal.aborted || !isSameLocation()) return

    const payload = act === 'promote'
      ? { type: 'skill.promote', scopeKind: 'project', skillId: selected.skillId, version: selected.latestVersion!.version }
      : act === 'rollback'
        ? { type: 'skill.rollback', scopeKind: 'project', skillId: selected.skillId }
        : { type: 'skill.disable', scopeKind: 'project', skillId: selected.skillId }

    const prev = await client.request<PreviewData>('preview', payload, signal)
    if (!prev.ok) return
    const outcome = await confirmAndCommit(prev.data)
    if (!signal.aborted && isSameLocation() && outcome === 'committed') {
      const msg = act === 'promote'
        ? 'Skill promoted'
        : act === 'rollback'
          ? 'Skill rolled back'
          : 'Skill disabled'
      ctx.ui.toast.show({ message: msg, variant: 'success' })
    }
    return
  }

  if (data.companions.length === 0) {
    ctx.ui.toast.show({ message: 'No companion guidance' })
    return
  }
  const comp = await ctx.ui.dialog.select<SkillsReadData['companions'][number]>({
    title: 'Select companion',
    options: data.companions.map((c) => ({
      title: c.targetSkillId,
      value: c,
      description: `${c.status} | ${c.guidance.slice(0, 48)}`,
    })),
  })
  if (!comp || signal.aborted || !isSameLocation()) return
  if (comp.status !== 'needs_revalidation') {
    await ctx.ui.dialog.alert({ title: comp.targetSkillId, message: `${comp.status}: ${comp.guidance}` })
    return
  }
  const prev = await client.request<PreviewData>('preview', {
    type: 'skill.companion.revalidate',
    scopeKind: 'project',
    targetSkillId: comp.targetSkillId,
  }, signal)
  if (!prev.ok) return
  const outcome = await confirmAndCommit(prev.data)
  if (!signal.aborted && isSameLocation() && outcome === 'committed') {
    ctx.ui.toast.show({ message: 'Companion revalidated', variant: 'success' })
  }
}
