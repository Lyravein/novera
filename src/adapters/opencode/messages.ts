import type { BootstrapToolCommand, SessionInfoLike } from '../../continuity/bootstrap.js'
import {
  extractCommandFromToolInput,
  isSuccessfulToolResult,
} from '../../learning/capture.js'
import type { ImportMode, ImportCursorRecord } from '../../storage/continuity-store.js'

function messageTimestamp(msg: Record<string, unknown>): number | undefined {
  const time = msg.time
  if (!time || typeof time !== 'object') return undefined
  const t = time as { completed?: unknown; created?: unknown }
  if (typeof t.completed === 'number' && Number.isFinite(t.completed)) return t.completed
  if (typeof t.created === 'number' && Number.isFinite(t.created)) return t.created
  return undefined
}

function inWindow(
  ts: number | undefined,
  cursor: { mode: ImportMode; windowStart: number; windowEnd: number } | undefined,
): boolean {
  if (!cursor || cursor.mode === 'all') return true
  if (ts === undefined) return true
  return ts >= cursor.windowStart && ts <= cursor.windowEnd
}

export function extractVerifiedCommandsFromHostMessages(
  session: SessionInfoLike,
  messages: ReadonlyArray<unknown>,
  cursor?: { mode: ImportMode; windowStart: number; windowEnd: number },
): BootstrapToolCommand[] {
  const candidates: BootstrapToolCommand[] = []
  const forkId = session.fork?.sessionID

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    const timestamp = messageTimestamp(msg)
    if (!inWindow(timestamp, cursor)) continue

    if (msg.type === 'shell') {
      if (
        msg.status === 'exited' &&
        msg.exit === 0 &&
        typeof msg.command === 'string' &&
        typeof msg.shellID === 'string'
      ) {
        candidates.push({
          command: msg.command,
          kind: 'shell',
          sourceKey: `${session.id}:${msg.shellID}`,
          forkSourceKey: forkId ? `${forkId}:${msg.shellID}` : undefined,
          taskKey: session.id,
          ...(timestamp !== undefined ? { timestamp } : {}),
        })
      }
      continue
    }

    if (msg.type === 'assistant' && Array.isArray(msg.content)) {
      const msgId = typeof msg.id === 'string' ? msg.id : session.id
      for (const rawPart of msg.content) {
        if (!rawPart || typeof rawPart !== 'object') continue
        const part = rawPart as {
          type?: unknown
          id?: unknown
          name?: unknown
          state?: { status?: unknown; input?: unknown; metadata?: unknown }
        }
        if (part.type !== 'tool' || typeof part.id !== 'string' || typeof part.name !== 'string') continue
        if (!part.state || typeof part.state !== 'object') continue
        const status = typeof part.state.status === 'string' ? part.state.status : ''
        if (!isSuccessfulToolResult(status, part.state)) continue
        const command = extractCommandFromToolInput(part.name, part.state.input)
        if (!command) continue
        candidates.push({
          command,
          kind: 'tool',
          sourceKey: `${session.id}:${part.id}`,
          forkSourceKey: forkId ? `${forkId}:${part.id}` : undefined,
          taskKey: `${session.id}:${msgId}`,
          ...(timestamp !== undefined ? { timestamp } : {}),
        })
      }
    }
  }

  return candidates
}
