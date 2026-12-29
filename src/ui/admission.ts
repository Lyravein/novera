import type { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from '../control/client.js'
import type { AdmissionView } from '../privacy/approval-reads.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]
export type AdmissionPage = { events: AdmissionView[] }

export function admissionSummary(event?: AdmissionView): string {
  if (!event) return 'No admission history'
  const reason = event.abstainReason ? ': ' + event.abstainReason : ''
  const counts = event.selectedCount + '/' + event.candidateCount + ' selected'
  const miss = event.items.find(item => item.decision !== 'injected')
  return event.outcome + reason + (event.pending ? ' (pending)' : '') + ' | ' + counts + (miss ? ' | ' + miss.decision : '')
}

export function formatAdmissionWhyLines(events: AdmissionView[]): string[] {
  if (!events.length) return [admissionSummary()]
  return events.flatMap(event => [
    admissionSummary(event),
    event.triggerKind + ' | ' + event.estimatedTokens + '/' + event.budgetTokens + ' tokens | ' + event.latencyMs + ' ms',
    ...event.items.map(i => '  ' + i.kind + ' ' + i.opaqueId + ' ' + i.decision + (i.score === null ? '' : ' ' + i.score.toFixed(2))),
  ])
}

export async function runWhyCommand({ ctx, client, signal, isSameLocation }: {
  ctx: TuiContext; client: LocalControlClient; signal: AbortSignal; isSameLocation: () => boolean
}) {
  const result = await client.request<AdmissionPage>('read.admission', { scopeKind: 'project' }, signal)
  if (signal.aborted || !isSameLocation()) return
  if (!result.ok) return ctx.ui.toast.show({ message: 'Private controls unavailable' })
  await ctx.ui.dialog.alert({ title: 'Novera admission history', message: formatAdmissionWhyLines(result.data.events).join('\n') })
}

// Publish the two private reads together, only for the original location and owner.
export async function readOwnerPanel<T>(client: LocalControlClient, signal: AbortSignal, current: () => boolean) {
  if (!current() || signal.aborted) return
  const stats = await client.request<T>('read.stats', { scopeKind: 'project' }, signal)
  if (!stats.ok || !current() || signal.aborted) return
  const page = await client.request<AdmissionPage>('read.admission', { scopeKind: 'project', limit: 1 }, signal)
  if (!page.ok || !current() || signal.aborted) return
  return { stats: stats.data, summary: admissionSummary(page.data.events[0]) }
}
