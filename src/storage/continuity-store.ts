import { purgeAuxiliaryDecision } from './admission-store.js'
import { wrapBunDatabase } from './db.js'
import { purgeFtsShadowTables } from './purge-hygiene.js'
import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'

export const CHECKPOINT_STATUSES = ['open', 'interrupted', 'compacted', 'completed'] as const
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number]

export const IMPORT_MODES = ['recent', 'fresh', 'all'] as const
export type ImportMode = (typeof IMPORT_MODES)[number]

export const IMPORT_STATUSES = ['idle', 'running', 'paused', 'completed'] as const
export type ImportStatus = (typeof IMPORT_STATUSES)[number]

export type CheckpointRecord = {
  id: string
  scope: string
  worktree: string
  sessionId: string
  revision: number
  status: CheckpointStatus
  goal: string
  currentState: string
  completedWork: string[]
  decisions: string[]
  blockers: string[]
  openTasks: string[]
  nextSteps: string[]
  memoryRefs: string[]
  modelId: string | null
  resumed: boolean
  createdAt: number
  updatedAt: number
  cardKind: 'checkpoint' | 'session_card'
  topicTerms: string[]
  expiresAt: number | null
}

export type UpsertCheckpointInput = {
  scope: string
  worktree: string
  sessionId: string
  status: CheckpointStatus
  goal: string
  currentState: string
  completedWork: readonly string[]
  decisions: readonly string[]
  blockers: readonly string[]
  openTasks: readonly string[]
  nextSteps: readonly string[]
  memoryRefs: readonly string[]
  modelId?: string | null
  cardKind?: 'checkpoint' | 'session_card'
  topicTerms?: readonly string[]
  expiresAt?: number | null
}

export type ImportCursorRecord = {
  scope: string
  worktree: string
  mode: ImportMode
  windowStart: number
  windowEnd: number
  nextCursor: string | null
  status: ImportStatus
  processedSessions: number
  skippedSessions: number
  importedFacts: number
  lastSessionId: string | null
  updatedAt: number
}

type CheckpointRow = {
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

type ImportCursorRow = {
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

function toCheckpoint(row: CheckpointRow): CheckpointRecord {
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

function toImportCursor(row: ImportCursorRow): ImportCursorRecord {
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

export type ContinuityStore = ReturnType<typeof createContinuityStore>

/**
 * SQLite persistence for session handoff checkpoints and bounded historical import cursors.
 * Methods operate directly on the connection so callers can compose them inside runImmediate.
 */
export function createContinuityStore(db: Database) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function continuityRevision(scope: string, worktree: string): string {
    assertScope(scope)
    const cpRow = db.query<{ cnt: number; max_rev: number | null; max_upd: number | null }, [string, string]>(
      'SELECT count(*) AS cnt, max(revision) AS max_rev, max(updated_at) AS max_upd FROM checkpoints WHERE scope=? AND worktree=?',
    ).get(scope, worktree)
    const resRow = db.query<{ id: string }, [string, string]>(
      "SELECT id FROM checkpoints WHERE scope=? AND worktree=? AND resumed=1 AND status != 'completed' LIMIT 1",
    ).get(scope, worktree)
    const curRow = db.query<{ status: string; updated_at: number }, [string, string]>(
      'SELECT status, updated_at FROM import_cursors WHERE scope=? AND worktree=?',
    ).get(scope, worktree)
    return `${cpRow?.cnt ?? 0}:${cpRow?.max_rev ?? 0}:${cpRow?.max_upd ?? 0}:${resRow?.id ?? ''}:${curRow?.status ?? ''}:${curRow?.updated_at ?? 0}`
  }

  function listCheckpoints(
    scope: string,
    worktree: string,
    opts?: { includeCompleted?: boolean; limit?: number },
  ): CheckpointRecord[] {
    assertScope(scope)
    const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 50)
    const includeCompleted = opts?.includeCompleted === true
    const sql = includeCompleted
      ? `SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND card_kind='checkpoint' ORDER BY resumed DESC, updated_at DESC, id DESC LIMIT ?`
      : `SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND card_kind='checkpoint' AND status != 'completed' ORDER BY resumed DESC, updated_at DESC, id DESC LIMIT ?`
    return db.query<CheckpointRow, [string, string, number]>(sql).all(scope, worktree, limit).map(toCheckpoint)
  }

  function getCheckpoint(scope: string, worktree: string, id: string): CheckpointRecord | undefined {
    assertScope(scope)
    const row = db.query<CheckpointRow, [string, string, string]>(
      'SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND id=?',
    ).get(scope, worktree, id)
    return row ? toCheckpoint(row) : undefined
  }

  function getCheckpointBySession(scope: string, worktree: string, sessionId: string): CheckpointRecord | undefined {
    assertScope(scope)
    const row = db.query<CheckpointRow, [string, string, string]>(
      'SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND session_id=?',
    ).get(scope, worktree, sessionId)
    return row ? toCheckpoint(row) : undefined
  }

  function getResumedCheckpoint(scope: string, worktree: string): CheckpointRecord | undefined {
    assertScope(scope)
    const row = db.query<CheckpointRow, [string, string]>(
      "SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND resumed=1 AND status != 'completed' ORDER BY updated_at DESC LIMIT 1",
    ).get(scope, worktree)
    return row ? toCheckpoint(row) : undefined
  }

  function upsertCheckpoint(input: UpsertCheckpointInput, nowMs = Date.now()): CheckpointRecord {
    assertScope(input.scope)
    const existing = db.query<CheckpointRow, [string, string]>(
      'SELECT * FROM checkpoints WHERE scope=? AND session_id=?',
    ).get(input.scope, input.sessionId)
    if (existing) {
      if (existing.worktree !== input.worktree) {
        throw new Error('Checkpoint worktree mismatch')
      }
      if (input.cardKind === 'session_card' && existing.card_kind !== 'session_card') return toCheckpoint(existing)
      const nextRevision = existing.revision + 1
      const nextResumed = input.status === 'completed' ? 0 : existing.resumed
      db.run(
        `UPDATE checkpoints
         SET revision=?, status=?, goal=?, current_state=?, completed_work=?, decisions=?,
             blockers=?, open_tasks=?, next_steps=?, memory_refs=?, model_id=?, resumed=?, updated_at=?, card_kind=?, topic_terms=?, expires_at=?
         WHERE scope=? AND id=?`,
        [
          nextRevision,
          input.status,
          input.goal,
          input.currentState,
          JSON.stringify([...input.completedWork]),
          JSON.stringify([...input.decisions]),
          JSON.stringify([...input.blockers]),
          JSON.stringify([...input.openTasks]),
          JSON.stringify([...input.nextSteps]),
          JSON.stringify([...input.memoryRefs]),
          input.modelId ?? null,
          nextResumed,
          nowMs,
          input.cardKind ?? 'checkpoint',
          JSON.stringify(input.topicTerms ?? []),
          input.cardKind === 'session_card' ? input.expiresAt ?? nowMs : null,
          input.scope,
          existing.id,
        ],
      )
      return getCheckpoint(input.scope, input.worktree, existing.id)!
    }

    const id = randomUUID()
    db.run(
      `INSERT INTO checkpoints(
        id, scope, worktree, session_id, revision, status, goal, current_state,
        completed_work, decisions, blockers, open_tasks, next_steps, memory_refs,
        model_id, resumed, created_at, updated_at, card_kind, topic_terms, expires_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)`,
      [
        id,
        input.scope,
        input.worktree,
        input.sessionId,
        1,
        input.status,
        input.goal,
        input.currentState,
        JSON.stringify([...input.completedWork]),
        JSON.stringify([...input.decisions]),
        JSON.stringify([...input.blockers]),
        JSON.stringify([...input.openTasks]),
        JSON.stringify([...input.nextSteps]),
        JSON.stringify([...input.memoryRefs]),
        input.modelId ?? null,
        nowMs,
        nowMs,
        input.cardKind ?? 'checkpoint',
        JSON.stringify(input.topicTerms ?? []),
        input.cardKind === 'session_card' ? input.expiresAt ?? nowMs : null,
      ],
    )
    return getCheckpoint(input.scope, input.worktree, id)!
  }

  function listSessionCards(scope: string, worktree: string, limit: number, nowMs: number): CheckpointRecord[] {
    assertScope(scope)
    return db.query<CheckpointRow, [string, string, number, number]>(
      `SELECT * FROM checkpoints WHERE scope=? AND worktree=? AND card_kind='session_card'
       AND expires_at>? ORDER BY updated_at DESC,id LIMIT ?`,
    ).all(scope, worktree, nowMs, Math.min(50, Math.max(1, limit))).map(toCheckpoint)
  }

  function searchSessionCards(scope: string, worktree: string, terms: readonly string[], opts: { excludeSessionId?: string; limit: number; nowMs?: number }) {
    assertScope(scope)
    const safe = [...new Set(terms.filter(term => /^[a-z0-9_-]{2,32}$/.test(term)))].slice(0, 12)
    if (!safe.length) return []
    const limit = Number.isInteger(opts.limit) ? Math.min(50, Math.max(1, opts.limit)) : 5
    const rows = db.query<CheckpointRow & { bm25_score: number }, [string, string, string, number, string, number]>(
      `SELECT c.*, -bm25(checkpoints_fts) AS bm25_score FROM checkpoints_fts
       JOIN checkpoints c ON c.rowid=checkpoints_fts.rowid
       WHERE checkpoints_fts MATCH ? AND c.scope=? AND c.worktree=? AND c.card_kind='session_card'
         AND c.expires_at>? AND c.session_id<>? ORDER BY bm25_score DESC,c.updated_at DESC,c.id LIMIT ?`,
    ).all(safe.map(term => `"${term}"`).join(' OR '), scope, worktree, opts.nowMs ?? Date.now(), opts.excludeSessionId ?? '', limit)
    return rows.map(row => ({ card: toCheckpoint(row), bm25Score: row.bm25_score }))
  }

  function deleteBySession(scope: string, sessionId: string): number {
    assertScope(scope)
    db.exec('PRAGMA secure_delete=ON')
    const rows = db.query<{ id: string }, [string, string]>('SELECT id FROM checkpoints WHERE scope=? AND session_id=?').all(scope, sessionId)
    for (const row of rows) purgeAuxiliaryDecision(wrapBunDatabase(db), scope, 'checkpoint', row.id)
    const deleted = db.run('DELETE FROM checkpoints WHERE scope=? AND session_id=?', [scope, sessionId]).changes
    if (deleted) purgeFtsShadowTables(wrapBunDatabase(db))
    return deleted
  }

  function revertSession(scope: string, sessionId: string, toMessageId: string): number {
    // Cards have no raw message log to rewind. Discard the derived snapshot.
    if (!toMessageId) return 0
    return deleteBySession(scope, sessionId)
  }

  function setResumedCheckpoint(
    scope: string,
    worktree: string,
    id: string,
    nowMs = Date.now(),
  ): CheckpointRecord | undefined {
    assertScope(scope)
    const target = getCheckpoint(scope, worktree, id)
    if (!target || target.status === 'completed') return undefined
    db.run('UPDATE checkpoints SET resumed=0 WHERE scope=? AND worktree=? AND resumed=1', [scope, worktree])
    db.run('UPDATE checkpoints SET resumed=1, updated_at=? WHERE scope=? AND worktree=? AND id=?', [
      nowMs,
      scope,
      worktree,
      id,
    ])
    return getCheckpoint(scope, worktree, id)
  }

  function completeCheckpoint(scope: string, worktree: string, id: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const res = db.run(
      `UPDATE checkpoints
       SET status='completed', resumed=0, revision=revision+1, updated_at=?
       WHERE scope=? AND worktree=? AND id=? AND status != 'completed'`,
      [nowMs, scope, worktree, id],
    )
    return res.changes > 0
  }

  function getImportCursor(scope: string, worktree: string): ImportCursorRecord | undefined {
    assertScope(scope)
    const row = db.query<ImportCursorRow, [string, string]>(
      'SELECT * FROM import_cursors WHERE scope=? AND worktree=?',
    ).get(scope, worktree)
    return row ? toImportCursor(row) : undefined
  }

  function initImportCursor(input: {
    scope: string
    worktree: string
    mode: ImportMode
    windowStart: number
    windowEnd: number
    nowMs?: number
  }): ImportCursorRecord {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    const status: ImportStatus = input.mode === 'fresh' ? 'completed' : 'idle'
    db.run('DELETE FROM import_seen_sessions WHERE scope=?', [input.scope])
    db.run(
      `INSERT INTO import_cursors(
        scope, worktree, mode, window_start, window_end, next_cursor, status,
        processed_sessions, skipped_sessions, imported_facts, last_session_id, updated_at
      ) VALUES(?,?,?,?,?,NULL,?,0,0,0,NULL,?)
      ON CONFLICT(scope) DO UPDATE SET
        worktree=excluded.worktree,
        mode=excluded.mode,
        window_start=excluded.window_start,
        window_end=excluded.window_end,
        next_cursor=NULL,
        status=excluded.status,
        processed_sessions=0,
        skipped_sessions=0,
        imported_facts=0,
        last_session_id=NULL,
        updated_at=excluded.updated_at`,
      [input.scope, input.worktree, input.mode, input.windowStart, input.windowEnd, status, nowMs],
    )
    return getImportCursor(input.scope, input.worktree)!
  }

  function setImportStatus(
    scope: string,
    worktree: string,
    status: ImportStatus,
    nowMs = Date.now(),
  ): ImportCursorRecord | undefined {
    assertScope(scope)
    const res = db.run(
      'UPDATE import_cursors SET status=?, updated_at=? WHERE scope=? AND worktree=?',
      [status, nowMs, scope, worktree],
    )
    if (res.changes === 0) return undefined
    return getImportCursor(scope, worktree)
  }

  function isSessionSeen(scope: string, sessionId: string): boolean {
    assertScope(scope)
    const row = db.query<{ seen: number }, [string, string]>(
      'SELECT 1 AS seen FROM import_seen_sessions WHERE scope=? AND session_id=?',
    ).get(scope, sessionId)
    return row?.seen === 1
  }

  function hasObservationOrExclusion(scope: string, source: string): boolean {
    assertScope(scope)
    const row = db.query<{ found: number }, [string, string, string, string]>(
      `SELECT 1 AS found FROM observations WHERE scope=? AND source=?
       UNION ALL
       SELECT 1 AS found FROM exclusions WHERE scope=? AND source=?
       LIMIT 1`,
    ).get(scope, source, scope, source)
    return row?.found === 1
  }

  function recordSessionBatchProgress(input: {
    scope: string
    worktree: string
    sessionId?: string
    outcome?: 'processed' | 'skipped'
    importedFactsDelta?: number
    nextCursor?: string | null
    status?: ImportStatus
    nowMs?: number
  }): ImportCursorRecord | undefined {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    return db.transaction(() => {
      let processedDelta = 0
      let skippedDelta = 0
      if (input.sessionId && input.outcome) {
        const seen = db.run(
          'INSERT OR IGNORE INTO import_seen_sessions(scope, session_id, outcome, processed_at) VALUES(?,?,?,?)',
          [input.scope, input.sessionId, input.outcome, nowMs],
        )
        if (seen.changes > 0) {
          if (input.outcome === 'processed') processedDelta = 1
          else skippedDelta = 1
        }
      }
      const factsDelta = Math.max(0, input.importedFactsDelta ?? 0)
      const sets = [
        'processed_sessions = processed_sessions + ?',
        'skipped_sessions = skipped_sessions + ?',
        'imported_facts = imported_facts + ?',
        'updated_at = ?',
      ]
      const params: Array<string | number | null> = [processedDelta, skippedDelta, factsDelta, nowMs]
      if (input.sessionId) {
        sets.push('last_session_id = ?')
        params.push(input.sessionId)
      }
      if (input.nextCursor !== undefined) {
        sets.push('next_cursor = ?')
        params.push(input.nextCursor)
      }
      if (input.status !== undefined) {
        sets.push('status = ?')
        params.push(input.status)
      }
      params.push(input.scope, input.worktree)
      db.run(`UPDATE import_cursors SET ${sets.join(', ')} WHERE scope=? AND worktree=?`, params)
      return getImportCursor(input.scope, input.worktree)
    }).immediate()
  }

  return {
    searchSessionCards,
    listSessionCards,
    deleteBySession,
    revertSession,
    continuityRevision,
    listCheckpoints,
    getCheckpoint,
    getCheckpointBySession,
    getResumedCheckpoint,
    upsertCheckpoint,
    setResumedCheckpoint,
    completeCheckpoint,
    getImportCursor,
    initImportCursor,
    setImportStatus,
    isSessionSeen,
    hasObservationOrExclusion,
    recordSessionBatchProgress,
  }
}
