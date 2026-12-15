import type { Context } from '@opencode/plugin/gui'
import type { OpenCodeClient } from '@opencode/client/promise'
import { NoveraControlIpc } from './ipc.js'

export type DesktopTarget = {
  readonly serverId: string
  readonly directory: string
  readonly client: OpenCodeClient
  readonly sessionId?: string
}

export type PreviewData = {
  readonly planId: string
  readonly planHash: string
  readonly scopeKind: 'project' | 'global'
  readonly action: string
  readonly summary: string
  readonly consequences: string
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

export async function selectScopeDesktop(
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
