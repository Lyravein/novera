import { createHash, randomUUID } from 'node:crypto'
import { auxiliaryId, sessionDigest, type AdmissionEventDraft, type AdmissionItemDraft, type AdmissionSurface } from './admission-types.js'
import type { SqliteDb } from './db.js'
import { deriveOpaqueMemoryId } from './opaque-id.js'
import { GLOBAL_SCOPE, isValidScope } from './scope.js'

const DAY = 86400000
const projectId = (value: string) => value !== GLOBAL_SCOPE && isValidScope(value)

function validate(event: AdmissionEventDraft) {
  if (!projectId(event.scope) || !projectId(event.id) || !projectId(event.turnId) ||
    !/^[0-9a-f]{64}$/.test(event.sessionHash) || ![event.queryTermCount, event.candidateCount, event.selectedCount,
      event.estimatedTokens, event.budgetTokens, event.latencyMs, event.createdAt].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Invalid admission event')
  }
  for (const item of event.items) {
    const memory = item.surface === 'memory'
    if ((item.sourceScope !== event.scope && !(memory && item.sourceScope === GLOBAL_SCOPE)) ||
      !(memory ? /^m_[0-9a-f]{10}$/ : /^a_[0-9a-f]{16}$/).test(item.opaqueId) ||
      (item.score !== null && !Number.isFinite(item.score)) || (item.rankPos !== null && !Number.isSafeInteger(item.rankPos))) {
      throw new Error('Invalid admission item')
    }
  }
}

// Existing pre-V10 stores can still run their original standalone memory operations.
function available(db: SqliteDb) {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='admission_events'").get()
}

function key(scope: string, kind: string) {
  return 'admission:' + createHash('sha256').update(`${scope}\0${kind}`).digest('hex')
}

function advance(db: SqliteDb, scope: string, kind: string) {
  db.run('INSERT OR REPLACE INTO novera_meta(key,value) VALUES(?,?)', [key(scope, kind), randomUUID()])
}

function removeSource(db: SqliteDb, scope: string, opaqueId: string) {
  return db.run(`DELETE FROM admission_events WHERE id IN
    (SELECT event_id FROM admission_items WHERE source_scope=? AND opaque_id=?)`, [scope, opaqueId]).changes
}

export function purgeFactDecisions(db: SqliteDb, scope: string, fact: string): number {
  if (!available(db)) return 0
  const rows = db.query<{ revision: number }>('SELECT DISTINCT revision FROM memories WHERE scope=? AND fact=?').all(scope, fact)
  if (rows.length) advance(db, scope, 'sources')
  let removed = 0
  for (const row of rows) removed += removeSource(db, scope, deriveOpaqueMemoryId(scope, fact, row.revision))
  return removed
}

// A matching task key may only exist in a different window's pending queue.
export function invalidatePendingNotices(db: SqliteDb, scope: string) {
  if (available(db)) advance(db, scope, 'notices')
}

export function purgeAuxiliaryDecision(db: SqliteDb, scope: string, surface: AdmissionSurface, id: string) {
  if (!available(db)) return
  advance(db, scope, 'sources')
  removeSource(db, scope, auxiliaryId(scope, surface, id))
}

export function purgeScopeDecisions(db: SqliteDb, scope: string, move = false) {
  if (!available(db)) return
  db.exec('PRAGMA secure_delete=ON')
  advance(db, scope, 'replace')
  if (move) advance(db, scope, 'move')
  db.run(`DELETE FROM admission_events WHERE scope=? OR id IN
    (SELECT event_id FROM admission_items WHERE source_scope=?)`, [scope, scope])
}

export function purgeSessionDecisions(db: SqliteDb, scope: string, session: string) {
  if (!available(db)) return
  const digest = sessionDigest(scope, session)
  advance(db, scope, digest)
  db.run('DELETE FROM admission_events WHERE scope=? AND session_hash=?', [scope, digest])
  for (const row of db.query<{ id: string }>('SELECT id FROM checkpoints WHERE scope=? AND session_id=?').all(scope, session)) {
    purgeAuxiliaryDecision(db, scope, 'checkpoint', row.id)
  }
}

export function hasSessionDecisions(db: SqliteDb, scope: string, session: string) {
  return available(db) && !!db.query('SELECT 1 FROM admission_events WHERE scope=? AND session_hash=? LIMIT 1')
    .get(scope, sessionDigest(scope, session))
}

export type AdmissionTraceStore = ReturnType<typeof createAdmissionTraceStore>

export function createAdmissionTraceStore(db: SqliteDb) {
  function barrier(scope: string, kind: string) {
    return db.query<{ value: string }>('SELECT value FROM novera_meta WHERE key=?').get(key(scope, kind))?.value ?? ''
  }
  function sessionGeneration(scope: string, sessionHash?: string) {
    return barrier(scope, 'replace') + ':' + (sessionHash ? barrier(scope, sessionHash) : '')
  }
  function generation(scope: string, sessionHash?: string) {
    return sessionGeneration(scope, sessionHash) + ':' + barrier(scope, 'sources')
  }

  // The maintenance owner supplies the transaction shared with metrics and notices.
  function recordBatch(events: readonly AdmissionEventDraft[]) {
    let count = 0
    for (const e of events) {
      validate(e)
      const inserted = db.run(`INSERT INTO admission_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING`, [e.id, e.scope, e.sessionHash, e.turnId, e.triggerKind, e.outcome,
        e.abstainReason, e.queryTermCount, e.candidateCount, e.selectedCount, e.estimatedTokens, e.budgetTokens,
        e.latencyMs, e.injectionPosition, e.createdAt])
      if (!inserted.changes) continue
      for (const i of e.items) db.run('INSERT INTO admission_items VALUES(?,?,?,?,?,?,?)', [e.id, i.sourceScope,
        i.opaqueId, i.surface, i.decision, i.score, i.rankPos])
      count++
    }
    return count
  }

  function listRecent(scope: string, opts: { limit?: number; onlyAbstained?: boolean } = {}): AdmissionEventDraft[] {
    if (!projectId(scope)) return []
    const limit = Math.max(1, Math.min(5000, Math.trunc(opts.limit ?? 10)))
    type Row = Omit<AdmissionEventDraft, 'items'> & AdmissionItemDraft
    const rows = db.query<Row>(`WITH recent AS (
      SELECT * FROM admission_events WHERE scope=? ${opts.onlyAbstained ? "AND outcome='abstained'" : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?)
      SELECT id, scope, session_hash AS sessionHash, turn_id AS turnId, trigger_kind AS triggerKind,
        outcome, abstain_reason AS abstainReason, query_term_count AS queryTermCount, candidate_count AS candidateCount,
        selected_count AS selectedCount, estimated_tokens AS estimatedTokens, budget_tokens AS budgetTokens,
        latency_ms AS latencyMs, injection_position AS injectionPosition, created_at AS createdAt,
        source_scope AS sourceScope, opaque_id AS opaqueId, surface, decision, score, rank_pos AS rankPos
      FROM recent LEFT JOIN admission_items ON event_id=id ORDER BY created_at DESC, id DESC, admission_items.rowid`)
      .all(scope, limit)
    const page = new Map<string, AdmissionEventDraft>()
    for (const { sourceScope, opaqueId, surface, decision, score, rankPos, ...event } of rows) {
      if (!page.has(event.id)) page.set(event.id, { ...event, items: [] })
      if (surface) page.get(event.id)!.items.push({ sourceScope, opaqueId, surface, decision, score, rankPos })
    }
    return [...page.values()]
  }

  // A committed duplicate may be outside the requested page or have a different outcome.
  function committedIds(scope: string, ids: string[]) {
    if (!ids.length || !projectId(scope)) return []
    const placeholders = ids.map(() => '?').join(',')
    return db.query<{ id: string }>(
      'SELECT id FROM admission_events WHERE scope=? AND id IN (' + placeholders + ')',
    ).all(scope, ...ids).map(row => row.id)
  }

  function pruneRetention(scope: string, nowMs = Date.now()) {
    return db.run(`DELETE FROM admission_events WHERE scope=? AND (created_at < ? OR id IN
      (SELECT id FROM admission_events WHERE scope=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 5000))`,
    [scope, nowMs - 14 * DAY, scope]).changes
  }

  return { recordBatch, listRecent, committedIds, pruneRetention, generation, sessionGeneration,
    noticeGeneration: (scope: string) => barrier(scope, 'notices'),
    locationGeneration: (scope: string) => barrier(scope, 'move'),
    purgeByFact: (scope: string, fact: string) => purgeFactDecisions(db, scope, fact) }
}
