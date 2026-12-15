import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'
import { createSkillCompanionOps } from './skill-companions-store.js'
import {
  COMPANION_STATUSES,
  parseJsonList,
  SKILL_EVOLUTION_MODES,
  SKILL_STATUSES,
  SKILL_VERSION_STATUSES,
  toSkill,
  toSkillVersion,
  type CompanionStatus,
  type SkillCompanionRecord,
  type SkillEvaluationRecord,
  type SkillEvolutionMode,
  type SkillRecord,
  type SkillRow,
  type SkillSettings,
  type SkillStatus,
  type SkillVersionRecord,
  type SkillVersionRow,
  type SkillVersionStatus,
} from './skill-types.js'

export {
  COMPANION_STATUSES,
  SKILL_EVOLUTION_MODES,
  SKILL_STATUSES,
  SKILL_VERSION_STATUSES,
  type CompanionStatus,
  type SkillCompanionRecord,
  type SkillEvaluationRecord,
  type SkillEvolutionMode,
  type SkillRecord,
  type SkillSettings,
  type SkillStatus,
  type SkillVersionRecord,
  type SkillVersionStatus,
}

const MAX_RETAINED_VERSIONS = 6

export type SkillStore = ReturnType<typeof createSkillStore>

export function createSkillStore(db: Database) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function skillRevision(scope: string): string {
    assertScope(scope)
    const setRow = db.query<{ updated_at: number }, [string]>(
      'SELECT updated_at FROM skill_settings WHERE scope=?',
    ).get(scope)
    const skRow = db.query<{ cnt: number; max_upd: number | null; act: number | null }, [string]>(
      "SELECT count(*) AS cnt, max(updated_at) AS max_upd, sum(CASE WHEN status='active' THEN 1 ELSE 0 END) AS act FROM skills WHERE scope=?",
    ).get(scope)
    const cpRow = db.query<{ cnt: number; max_upd: number | null }, [string]>(
      'SELECT count(*) AS cnt, max(updated_at) AS max_upd FROM skill_companions WHERE scope=?',
    ).get(scope)
    return `${setRow?.updated_at ?? 0}:${skRow?.cnt ?? 0}:${skRow?.max_upd ?? 0}:${skRow?.act ?? 0}:${cpRow?.cnt ?? 0}:${cpRow?.max_upd ?? 0}`
  }

  function getSkillSettings(scope: string): SkillSettings {
    assertScope(scope)
    const row = db.query<{ scope: string; evolution_mode: SkillEvolutionMode; updated_at: number }, [string]>(
      'SELECT * FROM skill_settings WHERE scope=?',
    ).get(scope)
    if (!row) return { scope, evolutionMode: 'automatic', updatedAt: 0 }
    return { scope: row.scope, evolutionMode: row.evolution_mode, updatedAt: row.updated_at }
  }

  function updateSkillSettings(scope: string, evolutionMode: SkillEvolutionMode, nowMs = Date.now()): SkillSettings {
    assertScope(scope)
    if (evolutionMode === 'automatic') {
      db.run('DELETE FROM skill_settings WHERE scope=?', [scope])
      return { scope, evolutionMode: 'automatic', updatedAt: 0 }
    }
    db.run(
      `INSERT INTO skill_settings(scope, evolution_mode, updated_at) VALUES(?,?,?)
       ON CONFLICT(scope) DO UPDATE SET evolution_mode=excluded.evolution_mode, updated_at=excluded.updated_at`,
      [scope, evolutionMode, nowMs],
    )
    return { scope, evolutionMode, updatedAt: nowMs }
  }

  function getSkillVersion(scope: string, skillRowId: string, version: number): SkillVersionRecord | undefined {
    assertScope(scope)
    const row = db.query<SkillVersionRow, [string, string, number]>(
      'SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=? AND version=?',
    ).get(scope, skillRowId, version)
    return row ? toSkillVersion(row) : undefined
  }

  function listSkillVersions(scope: string, skillRowId: string): SkillVersionRecord[] {
    assertScope(scope)
    return db.query<SkillVersionRow, [string, string]>(
      'SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=? ORDER BY version DESC',
    ).all(scope, skillRowId).map(toSkillVersion)
  }

  function hydrateSkill(row: SkillRow): SkillRecord {
    const active = row.active_version !== null ? getSkillVersion(row.scope, row.id, row.active_version) : undefined
    const latestRow = db.query<SkillVersionRow, [string, string]>(
      'SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=? ORDER BY version DESC LIMIT 1',
    ).get(row.scope, row.id)
    return toSkill(row, active, latestRow ? toSkillVersion(latestRow) : undefined)
  }

  function getSkillBySkillId(scope: string, skillId: string): SkillRecord | undefined {
    assertScope(scope)
    const row = db.query<SkillRow, [string, string]>(
      'SELECT * FROM skills WHERE scope=? AND skill_id=?',
    ).get(scope, skillId)
    return row ? hydrateSkill(row) : undefined
  }

  function getSkillByRowId(scope: string, id: string): SkillRecord | undefined {
    assertScope(scope)
    const row = db.query<SkillRow, [string, string]>(
      'SELECT * FROM skills WHERE scope=? AND id=?',
    ).get(scope, id)
    return row ? hydrateSkill(row) : undefined
  }

  function listSkills(scope: string, opts?: { includeDisabled?: boolean; limit?: number }): SkillRecord[] {
    assertScope(scope)
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 50)
    const sql = opts?.includeDisabled
      ? 'SELECT * FROM skills WHERE scope=? ORDER BY updated_at DESC LIMIT ?'
      : "SELECT * FROM skills WHERE scope=? AND status IN ('draft','active') ORDER BY updated_at DESC LIMIT ?"
    return db.query<SkillRow, [string, number]>(sql).all(scope, limit).map(hydrateSkill)
  }

  function pruneOldVersions(scope: string, skillRowId: string): void {
    const versions = listSkillVersions(scope, skillRowId)
    if (versions.length <= MAX_RETAINED_VERSIONS) return
    const toDelete = versions
      .slice(MAX_RETAINED_VERSIONS)
      .filter((v) => v.status !== 'active')
    for (const old of toDelete) {
      db.run('DELETE FROM skill_versions WHERE scope=? AND id=?', [scope, old.id])
    }
  }

  function saveSkillVersion(
    input: {
      scope: string
      skillId: string
      name: string
      description: string
      content: string
      contentHash: string
      triggerText: string
      prerequisites: string
      workflow: string
      exceptions: string
      verification: string
      positiveExamples: readonly string[]
      negativeExamples: readonly string[]
      evidenceRefs: readonly string[]
      diffSummary: string
      sourceProcedureId?: string | null
      activate: boolean
    },
    nowMs = Date.now(),
  ): { skill: SkillRecord; version: SkillVersionRecord } {
    assertScope(input.scope)
    const row = db.query<SkillRow, [string, string]>(
      'SELECT * FROM skills WHERE scope=? AND skill_id=?',
    ).get(input.scope, input.skillId)

    let rowId: string
    if (!row) {
      rowId = randomUUID()
      db.run(
        `INSERT INTO skills(
          id, scope, skill_id, name, description, status, active_version,
          source_procedure_id, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          rowId,
          input.scope,
          input.skillId,
          input.name,
          input.description,
          input.activate ? 'active' : 'draft',
          input.activate ? 1 : null,
          input.sourceProcedureId ?? null,
          nowMs,
          nowMs,
        ],
      )
    } else {
      rowId = row.id
    }

    const maxVer = db.query<{ v: number | null }, [string, string]>(
      'SELECT max(version) AS v FROM skill_versions WHERE scope=? AND skill_row_id=?',
    ).get(input.scope, rowId)?.v ?? 0
    const nextVersion = maxVer + 1

    if (input.activate) {
      db.run(
        "UPDATE skill_versions SET status='superseded' WHERE scope=? AND skill_row_id=? AND status='active'",
        [input.scope, rowId],
      )
    }

    const versionId = randomUUID()
    db.run(
      `INSERT INTO skill_versions(
        id, scope, skill_row_id, version, content, content_hash, trigger_text,
        prerequisites, workflow, exceptions, verification, positive_examples,
        negative_examples, evidence_refs, diff_summary, status, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        versionId,
        input.scope,
        rowId,
        nextVersion,
        input.content,
        input.contentHash,
        input.triggerText,
        input.prerequisites,
        input.workflow,
        input.exceptions,
        input.verification,
        JSON.stringify([...input.positiveExamples]),
        JSON.stringify([...input.negativeExamples]),
        JSON.stringify([...input.evidenceRefs]),
        input.diffSummary,
        input.activate ? 'active' : 'draft',
        nowMs,
      ],
    )

    if (row) {
      const nextStatus: SkillStatus = input.activate ? 'active' : (row.active_version !== null ? 'active' : 'draft')
      const nextActiveVer = input.activate ? nextVersion : row.active_version
      db.run(
        `UPDATE skills
         SET name=?, description=?, status=?, active_version=?,
             source_procedure_id=COALESCE(?, source_procedure_id), updated_at=?
         WHERE scope=? AND id=?`,
        [
          input.name,
          input.description,
          nextStatus,
          nextActiveVer,
          input.sourceProcedureId ?? null,
          nowMs,
          input.scope,
          rowId,
        ],
      )
    }

    pruneOldVersions(input.scope, rowId)
    return {
      skill: getSkillByRowId(input.scope, rowId)!,
      version: getSkillVersion(input.scope, rowId, nextVersion)!,
    }
  }

  function promoteSkillVersion(
    scope: string,
    skillId: string,
    version: number,
    nowMs = Date.now(),
  ): SkillRecord | undefined {
    assertScope(scope)
    const skill = getSkillBySkillId(scope, skillId)
    if (!skill) return undefined
    const target = getSkillVersion(scope, skill.id, version)
    if (!target || target.status === 'disabled' || target.status === 'rolled_back') return undefined

    db.run(
      "UPDATE skill_versions SET status='superseded' WHERE scope=? AND skill_row_id=? AND status='active'",
      [scope, skill.id],
    )
    db.run(
      "UPDATE skill_versions SET status='active' WHERE scope=? AND skill_row_id=? AND version=?",
      [scope, skill.id, version],
    )
    db.run(
      "UPDATE skills SET status='active', active_version=?, updated_at=? WHERE scope=? AND id=?",
      [version, nowMs, scope, skill.id],
    )
    return getSkillByRowId(scope, skill.id)
  }

  function rollbackSkill(
    scope: string,
    skillId: string,
    targetVersion?: number,
    nowMs = Date.now(),
  ): { action: 'rolled_back' | 'disabled'; skill: SkillRecord; version: number | null } | undefined {
    assertScope(scope)
    const skill = getSkillBySkillId(scope, skillId)
    if (!skill) return undefined

    const currentActive = skill.activeVersion
    const candidates = listSkillVersions(scope, skill.id).filter(
      (v) =>
        v.version !== currentActive &&
        v.status === 'superseded' &&
        (targetVersion === undefined || v.version === targetVersion),
    )
    if (targetVersion !== undefined && candidates.length === 0) {
      return undefined
    }

    if (currentActive !== null) {
      db.run(
        "UPDATE skill_versions SET status='rolled_back' WHERE scope=? AND skill_row_id=? AND version=?",
        [scope, skill.id, currentActive],
      )
    }

    const fallback = candidates[0]
    if (fallback) {
      db.run(
        "UPDATE skill_versions SET status='active' WHERE scope=? AND skill_row_id=? AND version=?",
        [scope, skill.id, fallback.version],
      )
      db.run(
        "UPDATE skills SET status='active', active_version=?, updated_at=? WHERE scope=? AND id=?",
        [fallback.version, nowMs, scope, skill.id],
      )
      return {
        action: 'rolled_back',
        skill: getSkillByRowId(scope, skill.id)!,
        version: fallback.version,
      }
    }

    db.run(
      "UPDATE skill_versions SET status='disabled' WHERE scope=? AND skill_row_id=? AND status='active'",
      [scope, skill.id],
    )
    db.run(
      "UPDATE skills SET status='disabled', active_version=NULL, updated_at=? WHERE scope=? AND id=?",
      [nowMs, scope, skill.id],
    )
    return {
      action: 'disabled',
      skill: getSkillByRowId(scope, skill.id)!,
      version: null,
    }
  }

  function disableSkill(scope: string, skillId: string, nowMs = Date.now()): SkillRecord | undefined {
    assertScope(scope)
    const skill = getSkillBySkillId(scope, skillId)
    if (!skill) return undefined
    db.run(
      "UPDATE skill_versions SET status='disabled' WHERE scope=? AND skill_row_id=? AND status IN ('active','draft')",
      [scope, skill.id],
    )
    db.run(
      "UPDATE skills SET status='disabled', active_version=NULL, updated_at=? WHERE scope=? AND id=?",
      [nowMs, scope, skill.id],
    )
    return getSkillByRowId(scope, skill.id)
  }

  function onScopeForget(scope: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const excluded = new Set(
      db.query<{ source: string }, [string]>('SELECT source FROM exclusions WHERE scope=?').all(scope).map((r) => r.source),
    )
    const invalidatedProcs = new Set(
      db.query<{ id: string }, [string]>("SELECT id FROM procedures WHERE scope=? AND status='invalidated'").all(scope).map((r) => r.id),
    )
    const nonDisabledSkills = db.query<SkillRow, [string]>(
      "SELECT * FROM skills WHERE scope=? AND status IN ('draft','active')",
    ).all(scope)
    let changed = false
    for (const skill of nonDisabledSkills) {
      const versions = db.query<SkillVersionRow, [string, string]>(
        "SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=? AND status IN ('draft','active')",
      ).all(scope, skill.id)
      const hasExcludedRef = versions.some((v) =>
        parseJsonList(v.evidence_refs).some((ref) => excluded.has(ref)),
      )
      const hasInvalidProc = skill.source_procedure_id ? invalidatedProcs.has(skill.source_procedure_id) : false
      if (hasExcludedRef || hasInvalidProc) {
        disableSkill(scope, skill.skill_id, nowMs)
        changed = true
      }
    }
    return changed
  }

  const companionOps = createSkillCompanionOps(db, assertScope, {
    getSkillBySkillId,
    getSkillVersion,
    rollbackSkill,
  })

  return {
    skillRevision,
    getSkillSettings,
    updateSkillSettings,
    listSkills,
    getSkillBySkillId,
    getSkillByRowId,
    listSkillVersions,
    getSkillVersion,
    saveSkillVersion,
    promoteSkillVersion,
    rollbackSkill,
    disableSkill,
    onScopeForget,
    ...companionOps,
  }
}
