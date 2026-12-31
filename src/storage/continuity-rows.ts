import type {
  CheckpointRecord, CheckpointStatus, ImportCursorRecord, ImportMode, ImportStatus,
} from './continuity-store.js'

export type CheckpointRow = {
  id: string
  scope: string
  worktree: string
  session_id: string
  revision: number
  status: CheckpointStatus
  goal: string
  current_state: string
  completed_work: string
  decisions: string
  blockers: string
  open_tasks: string
  next_steps: string
  memory_refs: string
  model_id: string | null
  resumed: number
  created_at: number
  updated_at: number
  card_kind: 'checkpoint' | 'session_card'
  topic_terms: string
  expires_at: number | null
}

export type ImportCursorRow = {
  scope: string
  worktree: string
  mode: ImportMode
  window_start: number
  window_end: number
  next_cursor: string | null
  status: ImportStatus
  processed_sessions: number
  skipped_sessions: number
  imported_facts: number
  last_session_id: string | null
  updated_at: number
}

function parseList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

export function toCheckpoint(row: CheckpointRow): CheckpointRecord {
  return {
    id: row.id,
    scope: row.scope,
    worktree: row.worktree,
    sessionId: row.session_id,
    revision: row.revision,
    status: row.status,
    goal: row.goal,
    currentState: row.current_state,
    completedWork: parseList(row.completed_work),
    decisions: parseList(row.decisions),
    blockers: parseList(row.blockers),
    openTasks: parseList(row.open_tasks),
    nextSteps: parseList(row.next_steps),
    memoryRefs: parseList(row.memory_refs),
    modelId: row.model_id,
    resumed: row.resumed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cardKind: row.card_kind ?? 'checkpoint',
    topicTerms: parseList(row.topic_terms ?? '[]'),
    expiresAt: row.expires_at ?? null,
  }
}

export function toImportCursor(row: ImportCursorRow): ImportCursorRecord {
  return {
    scope: row.scope,
    worktree: row.worktree,
    mode: row.mode,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    nextCursor: row.next_cursor,
    status: row.status,
    processedSessions: row.processed_sessions,
    skippedSessions: row.skipped_sessions,
    importedFacts: row.imported_facts,
    lastSessionId: row.last_session_id,
    updatedAt: row.updated_at,
  }
}
