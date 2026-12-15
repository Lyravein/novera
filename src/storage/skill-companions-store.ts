import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import {
  toCompanion,
  type CompanionRow,
  type CompanionStatus,
  type SkillCompanionRecord,
  type SkillRecord,
  type SkillVersionRecord,
} from './skill-types.js'

/** Create skill evaluation and manual-skill companion persistence operations. */
export function createSkillCompanionOps(
  db: Database,
  assertScope: (scope: string) => void,
  helpers: {
    getSkillBySkillId: (scope: string, skillId: string) => SkillRecord | undefined
    getSkillVersion: (scope: string, skillRowId: string, version: number) => SkillVersionRecord | undefined
    rollbackSkill: (
      scope: string,
      skillId: string,
      targetVersion?: number,
      nowMs?: number,
    ) => { action: 'rolled_back' | 'disabled'; skill: SkillRecord; version: number | null } | undefined
  },
) {
  function recordEvaluation(input: {
    scope: string
    skillId: string
    version?: number
    source: string
    outcome: 'passed' | 'regressed'
    note: string
    nowMs?: number
  }): { inserted: boolean; rollback?: { action: 'rolled_back' | 'disabled'; skill: SkillRecord; version: number | null } } {
    assertScope(input.scope)
    const nowMs = input.nowMs ?? Date.now()
    const skill = helpers.getSkillBySkillId(input.scope, input.skillId)
    if (!skill) throw new Error('Skill not found')
    const targetVer = input.version ?? skill.activeVersion ?? skill.latestVersion?.version
    if (!targetVer || !helpers.getSkillVersion(input.scope, skill.id, targetVer)) {
      throw new Error('Skill version not found')
    }

    const res = db.run(
      `INSERT OR IGNORE INTO skill_evaluations(id, scope, skill_row_id, version, source, outcome, note, created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [randomUUID(), input.scope, skill.id, targetVer, input.source, input.outcome, input.note, nowMs],
    )
    if (res.changes === 0) return { inserted: false }

    if (input.outcome === 'regressed' && skill.status === 'active' && skill.activeVersion === targetVer) {
      const rollback = helpers.rollbackSkill(input.scope, input.skillId, undefined, nowMs)
      return { inserted: true, rollback }
    }
    return { inserted: true }
  }

  function listCompanions(
    scope: string,
    opts?: { statuses?: readonly CompanionStatus[]; limit?: number },
  ): SkillCompanionRecord[] {
    assertScope(scope)
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 50)
    if (opts?.statuses && opts.statuses.length > 0) {
      const placeholders = opts.statuses.map(() => '?').join(',')
      return db.prepare<CompanionRow, Array<string | number>>(
        `SELECT * FROM skill_companions WHERE scope=? AND status IN (${placeholders}) ORDER BY updated_at DESC LIMIT ?`,
      ).all(scope, ...opts.statuses, limit).map(toCompanion)
    }
    return db.query<CompanionRow, [string, number]>(
      'SELECT * FROM skill_companions WHERE scope=? ORDER BY updated_at DESC LIMIT ?',
    ).all(scope, limit).map(toCompanion)
  }

  function getCompanion(scope: string, targetSkillId: string): SkillCompanionRecord | undefined {
    assertScope(scope)
    const row = db.query<CompanionRow, [string, string]>(
      'SELECT * FROM skill_companions WHERE scope=? AND target_skill_id=?',
    ).get(scope, targetSkillId)
    return row ? toCompanion(row) : undefined
  }

  function upsertCompanion(
    input: {
      scope: string
      targetSkillId: string
      targetFingerprint: string
      guidance: string
      triggerTerms: readonly string[]
    },
    nowMs = Date.now(),
  ): SkillCompanionRecord {
    assertScope(input.scope)
    const id = randomUUID()
    db.run(
      `INSERT INTO skill_companions(
        id, scope, target_skill_id, target_fingerprint, guidance, trigger_terms, status, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,'active',?,?)
      ON CONFLICT(scope, target_skill_id) DO UPDATE SET
        target_fingerprint=excluded.target_fingerprint,
        guidance=excluded.guidance,
        trigger_terms=excluded.trigger_terms,
        status='active',
        updated_at=excluded.updated_at`,
      [
        id,
        input.scope,
        input.targetSkillId,
        input.targetFingerprint,
        input.guidance,
        JSON.stringify([...input.triggerTerms]),
        nowMs,
        nowMs,
      ],
    )
    return getCompanion(input.scope, input.targetSkillId)!
  }

  function setCompanionStatus(
    scope: string,
    targetSkillId: string,
    status: CompanionStatus,
    nowMs = Date.now(),
  ): boolean {
    assertScope(scope)
    const res = db.run(
      'UPDATE skill_companions SET status=?, updated_at=? WHERE scope=? AND target_skill_id=? AND status != ?',
      [status, nowMs, scope, targetSkillId, status],
    )
    return res.changes > 0
  }

  function revalidateCompanion(
    scope: string,
    targetSkillId: string,
    newFingerprint: string,
    nowMs = Date.now(),
  ): SkillCompanionRecord | undefined {
    assertScope(scope)
    const res = db.run(
      "UPDATE skill_companions SET target_fingerprint=?, status='active', updated_at=? WHERE scope=? AND target_skill_id=?",
      [newFingerprint, nowMs, scope, targetSkillId],
    )
    if (res.changes === 0) return undefined
    return getCompanion(scope, targetSkillId)
  }

  function removeCompanion(scope: string, targetSkillId: string): boolean {
    assertScope(scope)
    const res = db.run('DELETE FROM skill_companions WHERE scope=? AND target_skill_id=?', [scope, targetSkillId])
    return res.changes > 0
  }

  return {
    recordEvaluation,
    listCompanions,
    getCompanion,
    upsertCompanion,
    setCompanionStatus,
    revalidateCompanion,
    removeCompanion,
  }
}
