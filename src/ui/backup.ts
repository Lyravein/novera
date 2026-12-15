import type { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from '../control/client.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

type BackupFileItem = {
  name: string
  size: number
  mtimeMs: number
}

export type BackupPreviewData = {
  planId: string
  planHash: string
  scopeKind: 'project' | 'global'
  action: string
  summary: string
  consequences: string
}

export async function runBackupCommand(deps: {
  ctx: TuiContext
  client: LocalControlClient
  command: 'backup' | 'backups' | 'export' | 'restore'
  signal: AbortSignal
  initialLoc: string
  isSameLocation: () => boolean
  selectScope: () => Promise<{ scopeKind: 'project' | 'global'; allowGlobal?: boolean } | undefined>
  confirmAndCommit: (preview: BackupPreviewData) => Promise<'committed' | 'cancelled' | 'unavailable' | 'stale'>
}): Promise<void> {
  const { ctx, client, command, signal, isSameLocation, selectScope, confirmAndCommit } = deps

  if (command === 'backups') {
    const listed = await client.request<{ backups: BackupFileItem[] }>('read.backups', {}, signal)
    if (!listed.ok || signal.aborted || !isSameLocation()) return
    if (listed.data.backups.length === 0) {
      ctx.ui.toast.show({ message: 'No backups found' })
      return
    }
    await ctx.ui.dialog.select<string>({
      title: `Backups (${listed.data.backups.length})`,
      options: listed.data.backups.map((b) => ({
        title: b.name,
        value: b.name,
        description: `${b.size} bytes`,
      })),
    })
    return
  }

  if (command === 'backup' || command === 'export') {
    const scope = await selectScope()
    if (!scope || signal.aborted || !isSameLocation()) return
    const prev = await client.request<BackupPreviewData>('preview', {
      type: 'backup.export',
      ...scope,
    }, signal)
    if (!prev.ok) {
      if (!signal.aborted && isSameLocation()) {
        ctx.ui.toast.show({ message: 'Private controls unavailable' })
      }
      return
    }
    const outcome = await confirmAndCommit(prev.data)
    if (signal.aborted || !isSameLocation()) return
    if (outcome === 'committed') ctx.ui.toast.show({ message: 'Backup saved', variant: 'success' })
    else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Archive changed; retry' })
    else if (outcome === 'unavailable') ctx.ui.toast.show({ message: 'Private controls unavailable' })
    return
  }

  const listed = await client.request<{ backups: BackupFileItem[] }>('read.backups', {}, signal)
  if (!listed.ok || signal.aborted || !isSameLocation()) return
  if (listed.data.backups.length === 0) {
    ctx.ui.toast.show({ message: 'No backups found' })
    return
  }
  const archiveName = await ctx.ui.dialog.select<string>({
    title: 'Select backup to restore',
    options: listed.data.backups.map((b) => ({
      title: b.name,
      value: b.name,
      description: `${b.size} bytes`,
    })),
  })
  if (!archiveName || signal.aborted || !isSameLocation()) return

  const scope = await selectScope()
  if (!scope || signal.aborted || !isSameLocation()) return

  const mode = await ctx.ui.dialog.select<'merge' | 'selective' | 'replace'>({
    title: 'Select restore mode',
    options: [
      { title: 'Merge (default)', value: 'merge', description: 'Keep existing memories and skip duplicates' },
      { title: 'Selective (preferences)', value: 'selective', description: 'Import preference records only' },
      { title: 'Replace scope', value: 'replace', description: 'Replace scope memories while keeping exclusions and grants' },
    ],
  })
  if (!mode || signal.aborted || !isSameLocation()) return

  const prev = await client.request<BackupPreviewData>('preview', {
    type: 'backup.restore',
    ...scope,
    archiveName,
    mode,
    ...(mode === 'selective' ? { kinds: ['preference'] } : {}),
  }, signal)
  if (!prev.ok) {
    if (!signal.aborted && isSameLocation()) {
      ctx.ui.toast.show({
        message: prev.code === 'rejected' || prev.code === 'invalid'
          ? 'Backup rejected'
          : 'Private controls unavailable',
      })
    }
    return
  }
  const outcome = await confirmAndCommit(prev.data)
  if (signal.aborted || !isSameLocation()) return
  if (outcome === 'committed') ctx.ui.toast.show({ message: 'Backup restored', variant: 'success' })
  else if (outcome === 'stale') ctx.ui.toast.show({ message: 'Archive changed; retry' })
  else if (outcome === 'unavailable') ctx.ui.toast.show({ message: 'Private controls unavailable' })
}
