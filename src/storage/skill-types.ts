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

export type SkillRow = {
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

export type SkillVersionRow = {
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

export type CompanionRow = {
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

export function parseJsonList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    return []
  }
}

export function toSkillVersion(row: SkillVersionRow): SkillVersionRecord {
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

export function toSkill(row: SkillRow, activeContent?: SkillVersionRecord, latestVersion?: SkillVersionRecord): SkillRecord {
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

export function toCompanion(row: CompanionRow): SkillCompanionRecord {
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
