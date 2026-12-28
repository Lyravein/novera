import { wrapBunDatabase, type SqliteDb } from './db.js'
import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import {
  toProcedure,
  type ProcedureRecord,
  type ProcedureRow,
  type ProcedureStatus,
} from './learning-types.js'

/** Create procedure CRUD, evidence tracking, and forget-reconciliation operations. */
export function createProcedureOps(db: Database, assertScope: (scope: string) => void) {
  function listProcedures(
    scope: string,
    opts?: { statuses?: readonly ProcedureStatus[]; limit?: number },
  ): ProcedureRecord[] {
    assertScope(scope)
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 50)
    if (opts?.statuses && opts.statuses.length > 0) {
      const placeholders = opts.statuses.map(() => '?').join(',')
      const rows = db.prepare<ProcedureRow, Array<string | number>>(
        `SELECT * FROM procedures WHERE scope=? AND status IN (${placeholders})
         ORDER BY confidence DESC, verified_tasks DESC, updated_at DESC LIMIT ?`,
      ).all(scope, ...opts.statuses, limit)
      return rows.map(toProcedure)
    }
    return db.query<ProcedureRow, [string, number]>(
      `SELECT * FROM procedures WHERE scope=?
       ORDER BY confidence DESC, verified_tasks DESC, updated_at DESC LIMIT ?`,
    ).all(scope, limit).map(toProcedure)
  }

  function getProcedure(scope: string, id: string): ProcedureRecord | undefined {
    assertScope(scope)
    const row = db.query<ProcedureRow, [string, string]>(
      'SELECT * FROM procedures WHERE scope=? AND id=?',
    ).get(scope, id)
    return row ? toProcedure(row) : undefined
  }

  function getProcedureByKey(scope: string, key: string): ProcedureRecord | undefined {
    assertScope(scope)
    const row = db.query<ProcedureRow, [string, string]>(
      'SELECT * FROM procedures WHERE scope=? AND key=?',
    ).get(scope, key)
    return row ? toProcedure(row) : undefined
  }

  function recomputeProcedureStats(
    scope: string,
    procId: string,
    lastOutcome: 'verified' | 'failed',
    nowMs: number,
  ): ProcedureRecord {
    const { vt, rs, rf } = readEvidenceCounts(wrapBunDatabase(db), scope, procId)
    const current = getProcedure(scope, procId)!
    let status = current.status
    let confidence = current.confidence

    if (lastOutcome === 'failed') {
      if ((status === 'candidate' && rf >= 1) || rf >= 2 || rf >= vt) {
        status = 'invalidated'
        confidence = Math.max(0.1, Number((confidence - 0.35).toFixed(2)))
      }
    } else if (status !== 'invalidated' && status !== 'archived') {
      if (vt >= 2) {
        status = 'active'
        confidence = Math.min(0.95, Number((0.55 + 0.15 * vt).toFixed(2)))
      } else {
        status = 'candidate'
        confidence = 0.55
      }
    }

    db.run(
      `UPDATE procedures
       SET status=?, confidence=?, verified_tasks=?, reuse_successes=?, reuse_failures=?,
           last_verified_at=?, updated_at=?
       WHERE scope=? AND id=?`,
      [
        status,
        confidence,
        vt,
        rs,
        rf,
        lastOutcome === 'verified' ? nowMs : current.lastVerifiedAt,
        nowMs,
        scope,
        procId,
      ],
    )

    if (lastOutcome === 'verified' && (status === 'candidate' || status === 'active')) {
      const peers = db.query<ProcedureRow, [string, string, string, string]>(
        `SELECT * FROM procedures
         WHERE scope=? AND category=? AND applicability=? AND id != ?
           AND status IN ('candidate','active','quarantined')`,
      ).all(scope, current.category, current.applicability, procId)
      for (const peer of peers) {
        if (peer.verified_tasks === vt && vt > 0 && rf === 0 && peer.reuse_failures === 0) {
          db.run("UPDATE procedures SET status='quarantined', updated_at=? WHERE scope=? AND id IN (?,?)", [
            nowMs,
            scope,
            procId,
            peer.id,
          ])
        } else if (vt > peer.verified_tasks && peer.status === 'quarantined') {
          db.run("UPDATE procedures SET status='archived', updated_at=? WHERE scope=? AND id=?", [
            nowMs,
            scope,
            peer.id,
          ])
        }
      }
    }

    return getProcedure(scope, procId)!
  }

  function upsertProcedureWithEvidence(input: {
    scope: string
    key: string
    category: string
    title: string
    guidance: string
    triggerTerms: readonly string[]
    applicability: string
    source: string
    taskKey: string
    outcome: 'verified' | 'failed'
    nowMs?: number
  }): ProcedureRecord | undefined {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    let proc = getProcedureByKey(input.scope, input.key)
    if (!proc) {
      if (input.outcome === 'failed') return undefined
      const id = randomUUID()
      db.run(
        `INSERT INTO procedures(
          id, scope, key, category, title, guidance, trigger_terms, applicability,
          status, confidence, verified_tasks, reuse_successes, reuse_failures,
          last_verified_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,'candidate',0.55,0,0,0,?,?,?)`,
        [
          id,
          input.scope,
          input.key,
          input.category,
          input.title,
          input.guidance,
          JSON.stringify([...input.triggerTerms]),
          input.applicability,
          nowMs,
          nowMs,
          nowMs,
        ],
      )
      proc = getProcedure(input.scope, id)!
    } else if (input.outcome === 'verified' && proc.status !== 'invalidated' && proc.status !== 'archived') {
      db.run(
        'UPDATE procedures SET title=?, guidance=?, trigger_terms=?, updated_at=? WHERE scope=? AND id=?',
        [input.title, input.guidance, JSON.stringify([...input.triggerTerms]), nowMs, input.scope, proc.id],
      )
    }

    db.run(
      'INSERT OR IGNORE INTO procedure_evidence(scope, procedure_id, source, task_key, outcome, created_at) VALUES(?,?,?,?,?,?)',
      [input.scope, proc.id, input.source, input.taskKey, input.outcome, nowMs],
    )
    return recomputeProcedureStats(input.scope, proc.id, input.outcome, nowMs)
  }

  function invalidateProcedure(scope: string, id: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const res = db.run(
      "UPDATE procedures SET status='invalidated', confidence=0.1, updated_at=? WHERE scope=? AND id=? AND status != 'invalidated'",
      [nowMs, scope, id],
    )
    return res.changes > 0
  }

  function reconcileForgottenProcedures(scope: string, nowMs: number): void {
    const affected = db.query<{ procedure_id: string }, [string]>(
      `SELECT DISTINCT pe.procedure_id FROM procedure_evidence pe
       JOIN exclusions ex ON ex.scope=pe.scope AND ex.source=pe.source
       WHERE pe.scope=?`,
    ).all(scope)
    if (affected.length === 0) return
    db.run(
      `DELETE FROM procedure_evidence WHERE scope=? AND source IN (SELECT source FROM exclusions WHERE scope=?)`,
      [scope, scope],
    )
    reconcileRemovedEvidence(wrapBunDatabase(db), scope, affected, nowMs)
  }

  return {
    listProcedures,
    getProcedure,
    getProcedureByKey,
    upsertProcedureWithEvidence,
    invalidateProcedure,
    reconcileForgottenProcedures,
  }
}

function readEvidenceCounts(db: SqliteDb, scope: string, procId: string) {
  const counts = db.query<{ vt: number; rs: number; rf: number; lastVerified: number }, [string, string]>(
    `SELECT
      count(DISTINCT CASE WHEN outcome='verified' THEN task_key END) AS vt,
      coalesce(sum(CASE WHEN outcome='verified' THEN 1 ELSE 0 END), 0) AS rs,
      coalesce(sum(CASE WHEN outcome='failed' THEN 1 ELSE 0 END), 0) AS rf,
      coalesce(max(CASE WHEN outcome='verified' THEN created_at END), 0) AS lastVerified
     FROM procedure_evidence WHERE scope=? AND procedure_id=?`,
  ).get(scope, procId)
  return {
    vt: counts?.vt ?? 0,
    rs: counts?.rs ?? 0,
    rf: counts?.rf ?? 0,
    lastVerified: counts?.lastVerified ?? 0,
  }
}

export function reconcileRemovedEvidence(
  db: SqliteDb,
  scope: string,
  affected: { procedure_id: string }[],
  nowMs: number,
): void {
  for (const { procedure_id } of affected) {
    const current = db.query<ProcedureRow>('SELECT * FROM procedures WHERE scope=? AND id=?').get(scope, procedure_id)
    if (!current) continue
    const { vt, rs, rf, lastVerified } = readEvidenceCounts(db, scope, procedure_id)
    let status = current.status
    let confidence = current.confidence
    if (vt === 0) {
      status = 'invalidated'
      confidence = 0.1
    } else if (status !== 'invalidated' && status !== 'archived') {
      if (vt < 2 && status === 'active') {
        status = 'candidate'
      }
      if ((status === 'candidate' && rf >= 1) || rf >= 2 || rf >= vt) {
        status = 'invalidated'
        confidence = 0.1
      } else {
        confidence = vt >= 2 ? Math.min(0.95, Number((0.55 + 0.15 * vt).toFixed(2))) : 0.55
      }
    }

    db.run(
      `UPDATE procedures
       SET status=?, confidence=?, verified_tasks=?, reuse_successes=?, reuse_failures=?, last_verified_at=?, updated_at=?
       WHERE scope=? AND id=?`,
      [status, confidence, vt, rs, rf, lastVerified, nowMs, scope, procedure_id],
    )
  }
}
