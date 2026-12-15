import { randomUUID } from 'node:crypto'
import { DEFAULT_RECENT_WINDOW_MS } from '../continuity/bootstrap.js'
import { sanitizeCheckpointInput, type SanitizedCheckpointDraft } from '../continuity/checkpoint.js'
import type {
  CheckpointRecord,
  ContinuityStore,
  ImportCursorRecord,
  ImportMode,
} from '../storage/continuity-store.js'

export type ContinuityApprovalAction =
  | {
      type: 'checkpoint.save'
      scopeKind: 'project'
      sessionId?: string
      status?: 'open' | 'interrupted' | 'compacted'
      goal: string
      currentState: string
      completedWork?: readonly string[]
      decisions?: readonly string[]
      blockers?: readonly string[]
      openTasks?: readonly string[]
      nextSteps?: readonly string[]
    }
  | { type: 'checkpoint.resume'; scopeKind: 'project'; checkpointId: string }
  | { type: 'checkpoint.complete'; scopeKind: 'project'; checkpointId: string }
  | { type: 'bootstrap.start'; scopeKind: 'project'; mode: ImportMode }
  | { type: 'bootstrap.pause'; scopeKind: 'project' }
  | { type: 'bootstrap.resume'; scopeKind: 'project' }

export function isContinuityAction(action: { type: string }): action is ContinuityApprovalAction {
  return action.type.startsWith('checkpoint.') || action.type.startsWith('bootstrap.')
}

export function previewContinuityAction(deps: {
  continuity?: ContinuityStore
  worktree?: string
  resolvedScope: string
  action: ContinuityApprovalAction
}):
  | {
      ok: true
      normalizedAction: ContinuityApprovalAction
      summary: string
      consequences: string
      sanitizedDraft?: SanitizedCheckpointDraft
    }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' } {
  const { continuity, worktree, resolvedScope, action } = deps
  if (!continuity || !worktree) return { ok: false, code: 'unavailable' }

  if (action.type === 'checkpoint.save') {
    const checked = sanitizeCheckpointInput({
      status: action.status,
      goal: action.goal,
      currentState: action.currentState,
      completedWork: action.completedWork,
      decisions: action.decisions,
      blockers: action.blockers,
      openTasks: action.openTasks,
      nextSteps: action.nextSteps,
    })
    if (!checked.ok) {
      return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
    }
    return {
      ok: true,
      normalizedAction: {
        ...action,
        goal: checked.draft.goal,
        currentState: checked.draft.currentState,
      },
      summary: `Save ${checked.draft.status} handoff checkpoint`,
      consequences: 'Stores sanitized task progress in local SQLite for this worktree only.',
      sanitizedDraft: checked.draft,
    }
  }

  if (action.type === 'checkpoint.resume') {
    const existing = continuity.getCheckpoint(resolvedScope, worktree, action.checkpointId)
    if (!existing || existing.status === 'completed') {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Resume handoff: ${existing.goal.slice(0, 64)}`,
      consequences: 'Marks this checkpoint active for transient context retrieval in this worktree.',
    }
  }

  if (action.type === 'checkpoint.complete') {
    const existing = continuity.getCheckpoint(resolvedScope, worktree, action.checkpointId)
    if (!existing || existing.status === 'completed') {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Complete handoff: ${existing.goal.slice(0, 64)}`,
      consequences: 'Marks checkpoint completed and stops automatic resume offers.',
    }
  }

  if (action.type === 'bootstrap.start') {
    const desc = action.mode === 'fresh'
      ? 'Start fresh with no historical import'
      : action.mode === 'recent'
        ? 'Initialize bounded 30-day historical import'
        : 'Initialize full historical import'
    return {
      ok: true,
      normalizedAction: action,
      summary: desc,
      consequences: 'Freezes window boundaries and tracks progress via a persistent scope cursor.',
    }
  }

  if (action.type === 'bootstrap.pause') {
    const cur = continuity.getImportCursor(resolvedScope, worktree)
    if (!cur || cur.status === 'completed' || cur.status === 'paused') {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: 'Pause historical import',
      consequences: 'Halts batch import while preserving the saved cursor and counters.',
    }
  }

  const cur = continuity.getImportCursor(resolvedScope, worktree)
  if (!cur || cur.status !== 'paused') {
    return { ok: false, code: 'unavailable' }
  }
  return {
    ok: true,
    normalizedAction: action,
    summary: 'Resume historical import',
    consequences: 'Re-enables bounded batch import from the persisted cursor.',
  }
}

export function commitContinuityAction(deps: {
  continuity: ContinuityStore
  worktree: string
  resolvedScope: string
  action: ContinuityApprovalAction
  sanitizedDraft?: SanitizedCheckpointDraft
  nowMs: number
}): {
  checkpoint?: CheckpointRecord
  completed?: boolean
  bootstrap?: ImportCursorRecord
} | null {
  const { continuity, worktree, resolvedScope, action, sanitizedDraft, nowMs } = deps

  if (action.type === 'checkpoint.save') {
    if (!sanitizedDraft) return null
    const sessionId = action.sessionId ?? `manual-${randomUUID()}`
    const checkpoint = continuity.upsertCheckpoint(
      {
        scope: resolvedScope,
        worktree,
        sessionId,
        ...sanitizedDraft,
      },
      nowMs,
    )
    return { checkpoint }
  }

  if (action.type === 'checkpoint.resume') {
    const checkpoint = continuity.setResumedCheckpoint(resolvedScope, worktree, action.checkpointId, nowMs)
    if (!checkpoint) return null
    return { checkpoint }
  }

  if (action.type === 'checkpoint.complete') {
    const completed = continuity.completeCheckpoint(resolvedScope, worktree, action.checkpointId, nowMs)
    if (!completed) return null
    return { completed }
  }

  if (action.type === 'bootstrap.start') {
    const windowStart = action.mode === 'recent' ? nowMs - DEFAULT_RECENT_WINDOW_MS : 0
    const bootstrap = continuity.initImportCursor({
      scope: resolvedScope,
      worktree,
      mode: action.mode,
      windowStart,
      windowEnd: nowMs,
      nowMs,
    })
    return { bootstrap }
  }

  if (action.type === 'bootstrap.pause') {
    const bootstrap = continuity.setImportStatus(resolvedScope, worktree, 'paused', nowMs)
    if (!bootstrap) return null
    return { bootstrap }
  }

  const bootstrap = continuity.setImportStatus(resolvedScope, worktree, 'idle', nowMs)
  if (!bootstrap) return null
  return { bootstrap }
}
