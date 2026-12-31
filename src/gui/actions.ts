import type { Context } from '@opencode/plugin/gui'
import { formatDoctorSummary } from '../diagnostics/platform.js'
import { doctor, health, novera } from '../rpc.js'
import { formatAdmissionWhyLines, type AdmissionPage } from '../ui/admission.js'
import { isPrivateCommand, NOVERA_COMMANDS, type NoveraCommandName } from '../ui/commands.js'
import {
  callControl,
  confirmAndCommitDesktop,
  getActiveTarget,
  probeControl,
  selectScopeDesktop,
  type DesktopTarget,
  type PreviewData,
} from './control-client.js'
import { runDomainDesktopCommand } from './domain-actions.js'

export {
  callControl,
  confirmAndCommitDesktop,
  getActiveTarget,
  probeControl,
  type DesktopTarget,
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

async function runHealthDesktop(ctx: Context, command: '' | 'status' | 'doctor'): Promise<void> {
  const target = getActiveTarget(ctx)
  const location = target ? { directory: target.directory } : undefined
  const rpcClient = (target?.client ?? ctx.client).rpc(novera)
  try {
    if (command === 'doctor') {
      const result = doctor.parse(await rpcClient.doctorSummary({}, { location, signal: ctx.signal }))
      if (result.finding !== 'ok') {
        ctx.toast.show({
          title: formatDoctorSummary(result, { localClientAvailable: false }),
          variant: 'error',
        })
        return
      }
      let probe: { available: boolean; reason: string } = { available: false, reason: 'no-session' }
      if (target) {
        try {
          probe = await probeControl(ctx, target)
        } catch {
          probe = { available: false, reason: 'client-ipc-unavailable' }
        }
      }
      const localOk = result.controls === 'local-only' && probe.available
      ctx.toast.show({
        title: formatDoctorSummary(result, {
          localClientAvailable: localOk,
          clientReason: probe.reason,
        }),
        variant: localOk ? 'success' : 'error',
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

  if (command === 'why') {
    const current = () => {
      const session = ctx.sessions.current()
      return !ctx.signal.aborted && session?.id === target.sessionId && session?.server.id === target.serverId &&
        session.location?.directory === target.directory
    }
    if (!current()) return
    const page = await callControl<AdmissionPage>(ctx, target, 'read.admission', { scopeKind: 'project' })
    if (!current()) return
    if (!page.ok) ctx.toast.show({ title: 'Private controls unavailable', variant: 'error' })
    else await ctx.dialogs.alert({ title: 'Novera admission history', description: formatAdmissionWhyLines(page.data.events).join('\n') })
    return
  }

  if (command === 'remember') {
    await runRememberFlow(ctx, target)
    return
  }

  if (await runDomainDesktopCommand(ctx, command, target)) {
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
      options: NOVERA_COMMANDS.filter((c) => !['help', 'claims', 'assert', 'cards'].includes(c.name)).map((c) => ({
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

  if (['claims', 'assert', 'cards'].includes(command)) {
    ctx.toast.show({ title: 'Use this command in the OpenCode terminal' })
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
