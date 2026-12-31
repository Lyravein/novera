import type { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from '../control/client.js'
import type { ClaimRecord } from '../storage/claims-store.js'
import type { CheckpointRecord } from '../storage/continuity-store.js'
import { parseExplicitDecision } from '../storage/manual-decisions.js'
import { validateMemoryBody } from '../privacy/filter.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]
export type ClaimsPage = { claims: ClaimRecord[] }

export function claimLabel(claim: ClaimRecord): string {
  return [claim.status, claim.epistemicClass, claim.userOverride ? 'pinned' : '', claim.body].filter(Boolean).join(' | ')
}

export async function runClaimCommand({ ctx, client, command, inline, signal, current, preview }: {
  ctx: TuiContext
  client: LocalControlClient
  command: 'claims' | 'assert' | 'cards'
  inline?: string
  signal: AbortSignal
  current: () => boolean
  preview: (payload: Record<string, unknown>) => Promise<void>
}) {
  const live = () => !signal.aborted && current()
  if (!live()) return
  const project = { scopeKind: 'project' }
  const dialog = ctx.ui.dialog
  const notify = (message: string) => ctx.ui.toast.show({ message })
  if (command === 'assert') {
    const text = inline ?? await dialog.prompt({ title: 'Assert a project choice', placeholder: 'runner=pytest, manager=bun, pref:style=concise or cfg:target=local' })
    if (!text || !live()) return
    const match = /^(?:claim:)?(runner|manager|(?:pref|cfg):[a-z][a-z0-9_]{0,47})\s*=\s*(.+)$/.exec(text.trim())
    if (!match || !validateMemoryBody(text).ok) return notify('Invalid or sensitive assertion')
    const [, label, raw] = match
    const value = raw.trim()
    // Only closed-vocabulary values may travel through slash arguments.
    if ((inline || label === 'runner' || label === 'manager') && !parseExplicitDecision('decision', label + ': ' + value)) {
      return notify('Use runner=pytest or manager=bun. Enter custom choices in /novera assert.')
    }
    return preview({ ...project, type: 'claim.assert', typedKey: 'claim:' + label, value })
  }
  if (command === 'cards') {
    const query = await dialog.prompt({ title: 'Search session cards', placeholder: 'Topic or leave blank for recent cards' })
    if (query == null || !live()) return
    const result = await client.request<{ cards: CheckpointRecord[] }>('read.session_cards',
      { ...project, query: query.trim() || undefined }, signal)
    if (!live()) return
    if (!result.ok) return notify('Private controls unavailable')
    if (!result.data.cards.length) return notify('No matching session cards')
    const card = await dialog.select<CheckpointRecord>({ title: 'Session cards', options: result.data.cards.map(c => ({
      title: c.goal, value: c, description: 'Expires ' + new Date(c.expiresAt!).toLocaleString(),
    })) })
    if (!card || !live() || !card.expiresAt || card.expiresAt <= Date.now()) return
    return dialog.alert({ title: card.goal, message: [card.currentState, ...card.completedWork, ...card.blockers, ...card.decisions].join('\n') })
  }
  const result = await client.request<ClaimsPage>('read.claims', { ...project, limit: 100 }, signal)
  if (!live()) return
  if (!result.ok) return notify('Private controls unavailable')
  if (!result.data.claims.length) return notify('No project claims')
  const claim = await dialog.select<ClaimRecord>({ title: 'Project claims', options: result.data.claims.map(c => ({
    title: c.body, value: c, description: claimLabel(c),
  })) })
  if (!claim || !live()) return
  const typedKey = claim.typedKey
  if (typedKey && claim.status === 'conflicted') {
    const sides = result.data.claims.filter(c => c.typedKey === typedKey && c.status === 'conflicted')
    const resolution = await dialog.select<'keep_user' | 'accept_observed'>({ title: 'Resolve ' + typedKey, options: [
      ...sides.filter(c => c.epistemicClass === 'user_asserted').map(c => ({
        title: 'Keep and pin ' + c.body, value: 'keep_user' as const,
      })),
      ...sides.filter(c => c.epistemicClass === 'verified_observation').map(c => ({
        title: 'Accept ' + c.body, value: 'accept_observed' as const,
      })),
    ] })
    if (resolution && live()) await preview({ ...project, type: 'claim.resolve', typedKey, resolution })
  } else if (typedKey && claim.userOverride && claim.fact === 'assert:' + typedKey) {
    await preview({ ...project, type: 'claim.unpin', typedKey })
  } else {
    await dialog.alert({ title: typedKey ?? 'Project claim', message: claimLabel(claim) })
  }
}
