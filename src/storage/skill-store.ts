import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'

export const SKILL_EVOLUTION_MODES = ['automatic', 'semi-automatic', 'manual'] as const
export type SkillEvolutionMode = (typeof SKILL_EVOLUTION_MODES)[number]

export const SKILL_STATUSES = ['draft', 'active', 'disabled', 'archived'] as const
export type SkillStatus = (typeof SKILL_STATUSES)[number]

export const SKILL_VERSION_STATUSES = ['draft', 'active', 'superseded', 'rolled_back', 'disabled'] as const
export type SkillVersionStatus = (typeof SKILL_VERSION_STATUSES)[number]

export const COMPANION_STATUSES = ['active', 'needs_revalidation', 'suspended'] as const
export type CompanionStatus = (typeof COMPANION_STATUSES)[number]

export type SkillSettings = {
  scope: string
  evolutionMode: SkillEvolutionMode
  updatedAt: number
}

export type SkillVersionRecord = {
  id: string
  scope: string
  skillRowId: string
  version: number
  content: string
  contentHash: string
  triggerText: string
  prerequisites: string
  workflow: string
  exceptions: string
  verification: string
  positiveExamples: string[]
  negativeExamples: string[]
  evidenceRefs: string[]
  diffSummary: string
  status: SkillVersionStatus
  createdAt: number
}

export type SkillRecord = {
  id: string
  scope: string
  skillId: string
  name: string
  description: string
  status: SkillStatus
  activeVersion: number | null
  sourceProcedureId: string | null
  createdAt: number
  updatedAt: number
  activeContent?: SkillVersionRecord
  latestVersion?: SkillVersionRecord
}

export type SkillEvaluationRecord = {
  id: string
  scope: string
  skillRowId: string
  version: number
  source: string
  outcome: 'passed' | 'regressed'
  note: string
  createdAt: number
}

export type SkillCompanionRecord = {
  id: string
  scope: string
  targetSkillId: string
  targetFingerprint: string
  guidance: string
  triggerTerms: string[]
  status: CompanionStatus
  createdAt: number
  updatedAt: number
}

type SkillRow = {
  id: string
  scope: string
  skill_id: string
  name: string
  description: string
  status: SkillStatus
  active_version: number | null
  source_procedure_id: string | null
  created_at: number
  updated_at: number
}

type SkillVersionRow = {
  id: string
  scope: string
  skill_row_id: string
  version: number
  content: string
  content_hash: string
  trigger_text: string
  prerequisites: string
  workflow: string
  exceptions: string
  verification: string
  positive_examples: string
  negative_examples: string
  evidence_refs: string
  diff_summary: string
  status: SkillVersionStatus
  created_at: number
}

type CompanionRow = {
  id: string
  scope: string
  target_skill_id: string
  target_fingerprint: string
  guidance: string
  trigger_terms: string
  status: CompanionStatus
  created_at: number
  updated_at: number
}

const MAX_RETAINED_VERSIONS = 6

function parseJsonList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    return []
  }
}

function toSkillVersion(row: SkillVersionRow): SkillVersionRecord {
  return {
    id: row.id,
    scope: row.scope,
    skillRowId: row.skill_row_id,
    version: row.version,
    content: row.content,
    contentHash: row.content_hash,
    triggerText: row.trigger_text,
    prerequisites: row.prerequisites,
    workflow: row.workflow,
    exceptions: row.exceptions,
    verification: row.verification,
    positiveExamples: parseJsonList(row.positive_examples),
    negativeExamples: parseJsonList(row.negative_examples),
    evidenceRefs: parseJsonList(row.evidence_refs),
    diffSummary: row.diff_summary,
    status: row.status,
    createdAt: row.created_at,
  }
}

function toSkill(row: SkillRow, activeContent?: SkillVersionRecord, latestVersion?: SkillVersionRecord): SkillRecord {
  return {
    id: row.id,
    scope: row.scope,
    skillId: row.skill_id,
    name: row.name,
    description: row.description,
    status: row.status,
    activeVersion: row.active_version,
    sourceProcedureId: row.source_procedure_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeContent,
    latestVersion,
  }
}

function toCompanion(row: CompanionRow): SkillCompanionRecord {
  return {
    id: row.id,
    scope: row.scope,
    targetSkillId: row.target_skill_id,
    targetFingerprint: row.target_fingerprint,
    guidance: row.guidance,
    triggerTerms: parseJsonList(row.trigger_terms),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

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
    let row = db.query<SkillRow, [string, string]>(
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
    const skill = getSkillBySkillId(input.scope, input.skillId)
    if (!skill) throw new Error('Skill not found')
    const targetVer = input.version ?? skill.activeVersion ?? skill.latestVersion?.version
    if (!targetVer || !getSkillVersion(input.scope, skill.id, targetVer)) {
      throw new Error('Skill version not found')
    }

    const res = db.run(
      `INSERT OR IGNORE INTO skill_evaluations(id, scope, skill_row_id, version, source, outcome, note, created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [randomUUID(), input.scope, skill.id, targetVer, input.source, input.outcome, input.note, nowMs],
    )
    if (res.changes === 0) return { inserted: false }

    if (input.outcome === 'regressed' && skill.status === 'active' && skill.activeVersion === targetVer) {
      const rollback = rollbackSkill(input.scope, input.skillId, undefined, nowMs)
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
    recordEvaluation,
    listCompanions,
    getCompanion,
    upsertCompanion,
    setCompanionStatus,
    revalidateCompanion,
    removeCompanion,
    onScopeForget,
  }
}
