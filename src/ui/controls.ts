import type { Plugin } from '@opencode/plugin/tui'
import { connectLocalControl, type LocalControlClient } from '../control/client.js'
import { runBackupCommand } from './backup.js'
import type { PrivateCommandName } from './commands.js'
import { runContinuityCommand } from './continuity.js'
import { runLearningCommand } from './learning.js'
import { runSkillsCommand } from './skills.js'
import { runWhyCommand } from './admission.js'
import { runClaimCommand } from './claims.js'
import { runStatsCommand } from './stats.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type MemoryItem = {
  id: number
  fact: string
  revision: number
  body: string
  kind: string
  origin: string
}

type GrantItem = {
  id: string
  purpose: string
  destination: string
  dataClasses: string[]
  historical: boolean
}

type PreviewData = {
  planId: string
  planHash: string
  scopeKind: 'project' | 'global'
  action: string
  summary: string
  consequences: string
}

export async function openControls(
  ctx: TuiContext,
  signal: AbortSignal,
): Promise<LocalControlClient | undefined> {
  if (signal.aborted || !ctx.location?.directory) return undefined
  try {
    const info = await ctx.client.server.info({ signal })
    if (signal.aborted) return undefined
    return await connectLocalControl({
      directory: ctx.location.directory,
      serverInfo: info,
    })
  } catch {
    return undefined
  }
}

export async function checkLocalControlsAvailable(
  ctx: TuiContext,
  signal: AbortSignal,
): Promise<boolean> {
  const client = await openControls(ctx, signal)
  if (!client) return false
  client.close()
  return true
}

function isSameLocation(ctx: TuiContext, initial: string): boolean {
  return JSON.stringify(ctx.location) === initial
}

async function selectScope(
  ctx: TuiContext,
): Promise<{ scopeKind: 'project' | 'global'; allowGlobal?: boolean } | undefined> {
  const choice = await ctx.ui.dialog.select<'project' | 'global'>({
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

async function confirmAndCommit(
  ctx: TuiContext,
  client: LocalControlClient,
  preview: PreviewData,
  signal: AbortSignal,
  initialLoc: string,
): Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'> {
  const confirmed = await ctx.ui.dialog.confirm({
    title: 'Confirm Novera action',
    message: `${preview.summary}\n${preview.consequences}`,
    label: { confirm: 'Confirm', cancel: 'Cancel' },
  })
  if (confirmed !== true || signal.aborted || !isSameLocation(ctx, initialLoc)) {
    await client.request('cancel', { planId: preview.planId }, signal)
    return 'cancelled'
  }
  const res = await client.request('commit', { planId: preview.planId, planHash: preview.planHash }, signal)
  if (res.ok) return 'committed'
  return res.code === 'stale' ? 'stale' : 'unavailable'
}

async function previewAndCommitMemory(
  ctx: TuiContext,
  client: LocalControlClient,
  payload: Record<string, unknown>,
  successMessage: string,
  signal: AbortSignal,
  initialLoc: string,
): Promise<void> {
  const prev = await client.request<PreviewData>('preview', payload, signal)
  if (signal.aborted || !isSameLocation(ctx, initialLoc)) return
  if (!prev.ok) {
    if (!signal.aborted && isSameLocation(ctx, initialLoc)) {
      ctx.ui.toast.show({
        message: prev.code === 'rejected'
          ? 'Memory rejected by privacy filter'
          : 'Private controls unavailable',
      })
    }
    return
  }
  const outcome = await confirmAndCommit(ctx, client, prev.data, signal, initialLoc)
  if (signal.aborted || !isSameLocation(ctx, initialLoc)) return
  if (outcome === 'committed') ctx.ui.toast.show({ message: successMessage, variant: 'success' })
  else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Memory changed before confirm; retry' })
  else if (outcome === 'unavailable') ctx.ui.toast.show({ message: 'Private controls unavailable' })
}

export type PrivateCommand = PrivateCommandName

export async function runPrivateCommand(
  ctx: TuiContext,
  command: PrivateCommand,
  signal: AbortSignal,
  trackClient: (client: LocalControlClient | undefined, expectedCurrent?: LocalControlClient) => void,
  inline?: string,
): Promise<void> {
  const initialLoc = JSON.stringify(ctx.location)
  const client = await openControls(ctx, signal)
  if (!client) {
    if (!signal.aborted && isSameLocation(ctx, initialLoc)) {
      ctx.ui.toast.show({ message: 'Private controls locked (local owner session required)' })
    }
    return
  }
  if (signal.aborted) {
    client.close()
    return
  }
  trackClient(client)
  try {
    if (command === 'assert' || command === 'claims' || command === 'cards') {
      await runClaimCommand({ ctx, client, command, signal, inline, current: () => isSameLocation(ctx, initialLoc),
        preview: payload => previewAndCommitMemory(ctx, client, payload, 'Project claims updated', signal, initialLoc) })
      return
    }
    if (command === 'why') {
      await runWhyCommand({ ctx, client, signal, isSameLocation: () => isSameLocation(ctx, initialLoc) })
      return
    }
    if (command === 'stats' || command === 'report') {
      await runStatsCommand({
        ctx,
        client,
        command,
        signal,
        isSameLocation: () => isSameLocation(ctx, initialLoc),
      })
      return
    }

    if (command === 'skills') {
      await runSkillsCommand({
        ctx,
        client,
        signal,
        isSameLocation: () => isSameLocation(ctx, initialLoc),
        confirmAndCommit: (preview) => confirmAndCommit(ctx, client, preview, signal, initialLoc),
      })
      return
    }

    if (command === 'reflect' || command === 'learn' || command === 'settings') {
      await runLearningCommand({
        ctx,
        client,
        command,
        signal,
        isSameLocation: () => isSameLocation(ctx, initialLoc),
        confirmAndCommit: (preview) => confirmAndCommit(ctx, client, preview, signal, initialLoc),
      })
      return
    }

    if (command === 'handoff' || command === 'resume' || command === 'import' || command === 'relink') {
      await runContinuityCommand({
        ctx,
        client,
        command,
        signal,
        isSameLocation: () => isSameLocation(ctx, initialLoc),
        confirmAndCommit: (preview) => confirmAndCommit(ctx, client, preview, signal, initialLoc),
      })
      return
    }

    if (command === 'backup' || command === 'backups' || command === 'export' || command === 'restore') {
      await runBackupCommand({
        ctx,
        client,
        command,
        signal,
        initialLoc,
        isSameLocation: () => isSameLocation(ctx, initialLoc),
        selectScope: () => selectScope(ctx),
        confirmAndCommit: (preview) => confirmAndCommit(ctx, client, preview, signal, initialLoc),
      })
      return
    }

    if (command === 'remember') {
      const text = await ctx.ui.dialog.prompt({
        title: 'Remember (project)',
        placeholder: 'Enter a concise preference or project note...',
      })
      if (!text || signal.aborted || !isSameLocation(ctx, initialLoc)) return
      await previewAndCommitMemory(
        ctx,
        client,
        {
          type: 'remember',
          scopeKind: 'project',
          kind: 'note',
          body: text,
        },
        'Memory saved',
        signal,
        initialLoc,
      )
      return
    }

    const scope = await selectScope(ctx)
    if (!scope || signal.aborted || !isSameLocation(ctx, initialLoc)) return

    if (command === 'grants') {
      const listed = await client.request<{ grants: GrantItem[] }>('read.grants', scope, signal)
      if (!listed.ok || signal.aborted || !isSameLocation(ctx, initialLoc)) return
      if (listed.data.grants.length === 0) {
        ctx.ui.toast.show({ message: `No active disclosure grants in ${scope.scopeKind} scope` })
        return
      }
      const grantId = await ctx.ui.dialog.select<string>({
        title: `Disclosure grants (${scope.scopeKind})`,
        options: listed.data.grants.map((g) => ({
          title: `${g.purpose} -> ${g.destination}`,
          value: g.id,
          description: `${g.dataClasses.join(', ')}${g.historical ? ' (historical)' : ''}`,
        })),
      })
      if (!grantId || signal.aborted || !isSameLocation(ctx, initialLoc)) return
      const prev = await client.request<PreviewData>('preview', {
        type: 'grant.revoke',
        ...scope,
        grantId,
      }, signal)
      if (!prev.ok) return
      const outcome = await confirmAndCommit(ctx, client, prev.data, signal, initialLoc)
      if (!signal.aborted && isSameLocation(ctx, initialLoc) && outcome === 'committed') {
        ctx.ui.toast.show({ message: 'Grant revoked', variant: 'success' })
      }
      return
    }

    const listed = await client.request<{ items: MemoryItem[]; total: number }>('read.list', {
      ...scope,
      limit: 50,
      offset: 0,
    }, signal)
    if (!listed.ok || signal.aborted || !isSameLocation(ctx, initialLoc)) return
    if (listed.data.items.length === 0) {
      ctx.ui.toast.show({ message: `No memories in ${scope.scopeKind} scope` })
      return
    }

    const selected = await ctx.ui.dialog.select<MemoryItem>({
      title: `Memories (${scope.scopeKind}, ${listed.data.total})`,
      options: listed.data.items.map((item) => ({
        title: item.body.slice(0, 72),
        value: item,
        description: `${item.kind} | rev ${item.revision} | ${item.origin}`,
      })),
    })
    if (!selected || signal.aborted || !isSameLocation(ctx, initialLoc)) return

    if (command === 'memory') {
      await ctx.ui.dialog.alert({
        title: `${selected.kind} (rev ${selected.revision})`,
        message: selected.body,
      })
      return
    }

    if (command === 'edit') {
      const updated = await ctx.ui.dialog.prompt({
        title: 'Edit memory',
        value: selected.body,
      })
      if (!updated || signal.aborted || !isSameLocation(ctx, initialLoc)) return
      await previewAndCommitMemory(
        ctx,
        client,
        {
          type: 'edit',
          ...scope,
          fact: selected.fact,
          body: updated,
        },
        'Memory updated',
        signal,
        initialLoc,
      )
      return
    }

    if (command === 'forget') {
      const prev = await client.request<PreviewData>('preview', {
        type: 'forget',
        ...scope,
        fact: selected.fact,
      }, signal)
      if (!prev.ok) return
      const outcome = await confirmAndCommit(ctx, client, prev.data, signal, initialLoc)
      if (signal.aborted || !isSameLocation(ctx, initialLoc)) return
      if (outcome === 'committed') ctx.ui.toast.show({ message: 'Memory forgotten', variant: 'success' })
      else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Memory changed before confirm; retry' })
    }
  } finally {
    trackClient(undefined, client)
    client.close()
  }
}
