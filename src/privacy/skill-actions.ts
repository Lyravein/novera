import {
  publishSkillAtomically,
  removePublishedSkill,
  stageSkillDraft,
} from '../skills/publisher.js'
import {
  fingerprintContent,
  validateCompanionInput,
  validateSkillDraft,
  type InstalledSkillRef,
  type ValidatedSkillDraft,
} from '../skills/validator.js'
import type {
  SkillCompanionRecord,
  SkillEvolutionMode,
  SkillRecord,
  SkillSettings,
  SkillStore,
  SkillVersionRecord,
} from '../storage/skill-store.js'
import { validateMemoryBody } from './filter.js'

export type SkillApprovalAction =
  | { type: 'skill.settings'; scopeKind: 'project'; evolutionMode: SkillEvolutionMode }
  | {
      type: 'skill.save'
      scopeKind: 'project'
      skillId: string
      name: string
      description: string
      trigger: string
      prerequisites: string
      workflow: string
      exceptions: string
      verification: string
      positiveExamples: readonly string[]
      negativeExamples: readonly string[]
      evidenceRefs?: readonly string[]
      sourceProcedureId?: string | null
      diffSummary?: string
    }
  | { type: 'skill.promote'; scopeKind: 'project'; skillId: string; version: number }
  | { type: 'skill.rollback'; scopeKind: 'project'; skillId: string; targetVersion?: number }
  | { type: 'skill.disable'; scopeKind: 'project'; skillId: string }
  | {
      type: 'skill.evaluate'
      scopeKind: 'project'
      skillId: string
      version?: number
      source: string
      outcome: 'passed' | 'regressed'
      note: string
    }
  | {
      type: 'skill.companion.save'
      scopeKind: 'project'
      targetSkillId: string
      guidance: string
      triggerTerms?: readonly string[]
    }
  | { type: 'skill.companion.revalidate'; scopeKind: 'project'; targetSkillId: string }

export function isSkillAction(action: { type: string }): action is SkillApprovalAction {
  return action.type.startsWith('skill.')
}

export function previewSkillAction(deps: {
  skills?: SkillStore
  skillsRootDir?: () => string
  getInstalledManualSkills?: () => readonly InstalledSkillRef[]
  resolvedScope: string
  action: SkillApprovalAction
}):
  | {
      ok: true
      normalizedAction: SkillApprovalAction
      summary: string
      consequences: string
      validatedSkill?: { draft: ValidatedSkillDraft; markdown: string; contentHash: string }
      companionTarget?: { targetSkillId: string; fingerprint: string; guidance: string; triggerTerms: string[] }
    }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' } {
  const { skills, skillsRootDir, getInstalledManualSkills, resolvedScope, action } = deps
  if (!skills || !skillsRootDir) return { ok: false, code: 'unavailable' }

  if (action.type === 'skill.settings') {
    return {
      ok: true,
      normalizedAction: action,
      summary: `Set skill evolution mode to ${action.evolutionMode}`,
      consequences: 'Controls whether validated learned skills auto-activate or stage as drafts.',
    }
  }

  const manualSkills = getInstalledManualSkills?.() ?? []

  if (action.type === 'skill.save') {
    const existing = skills.listSkills(resolvedScope, { includeDisabled: true, limit: 50 }).map((s) => {
      const ver = s.activeContent ?? s.latestVersion
      return {
        skillId: s.skillId,
        name: s.name,
        description: s.description,
        workflow: ver?.workflow ?? '',
        triggerText: ver?.triggerText ?? '',
      }
    })
    const revising = existing.some((s) => s.skillId === action.skillId) ? action.skillId : undefined
    const validated = validateSkillDraft(action, {
      installedManualSkills: manualSkills,
      existingLearnedSkills: existing,
      revisingSkillId: revising,
    })
    if (!validated.ok) return { ok: false, code: validated.code }
    const mode = skills.getSkillSettings(resolvedScope).evolutionMode
    return {
      ok: true,
      normalizedAction: { ...action, skillId: validated.draft.skillId, name: validated.draft.name },
      summary: mode === 'automatic'
        ? `Save and activate learned skill ${validated.draft.skillId}`
        : `Stage learned skill draft ${validated.draft.skillId}`,
      consequences: mode === 'automatic'
        ? 'Validates, versions in SQLite, and publishes to owner-only learned skills.'
        : 'Stages draft outside skill discovery until explicitly promoted.',
      validatedSkill: {
        draft: validated.draft,
        markdown: validated.markdown,
        contentHash: validated.contentHash,
      },
    }
  }

  if (action.type === 'skill.promote') {
    const sk = skills.getSkillBySkillId(resolvedScope, action.skillId)
    const ver = sk ? skills.getSkillVersion(resolvedScope, sk.id, action.version) : undefined
    if (!sk || !ver || ver.status === 'disabled' || ver.status === 'rolled_back') {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Promote ${action.skillId} v${action.version}`,
      consequences: 'Publishes this version atomically to active learned skills.',
    }
  }

  if (action.type === 'skill.rollback') {
    const sk = skills.getSkillBySkillId(resolvedScope, action.skillId)
    if (!sk || sk.status !== 'active') return { ok: false, code: 'unavailable' }
    if (action.targetVersion !== undefined) {
      const target = skills.getSkillVersion(resolvedScope, sk.id, action.targetVersion)
      if (!target || target.version === sk.activeVersion || target.status !== 'superseded') {
        return { ok: false, code: 'invalid' }
      }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Rollback learned skill ${action.skillId}`,
      consequences: 'Restores the previous good version or disables the skill if none exists.',
    }
  }

  if (action.type === 'skill.disable') {
    const sk = skills.getSkillBySkillId(resolvedScope, action.skillId)
    if (!sk || sk.status === 'disabled') return { ok: false, code: 'unavailable' }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Disable learned skill ${action.skillId}`,
      consequences: 'Removes published SKILL.md from discovery and stops activation.',
    }
  }

  if (action.type === 'skill.evaluate') {
    const sk = skills.getSkillBySkillId(resolvedScope, action.skillId)
    if (!sk) return { ok: false, code: 'unavailable' }
    const targetVer = action.version ?? sk.activeVersion ?? sk.latestVersion?.version
    if (!targetVer || !skills.getSkillVersion(resolvedScope, sk.id, targetVer)) {
      return { ok: false, code: 'invalid' }
    }
    const noteCheck = validateMemoryBody(action.note)
    if (!noteCheck.ok) return { ok: false, code: noteCheck.reason === 'sensitive' ? 'rejected' : 'invalid' }
    return {
      ok: true,
      normalizedAction: { ...action, note: noteCheck.body },
      summary: `Record ${action.outcome} evaluation for ${action.skillId}`,
      consequences: action.outcome === 'regressed'
        ? 'Automatically rolls back to the prior version or disables if no good version remains.'
        : 'Records verified evaluation evidence in SQLite.',
    }
  }

  if (action.type === 'skill.companion.save') {
    const checked = validateCompanionInput(action)
    if (!checked.ok) return { ok: false, code: checked.code }
    const target = manualSkills.find((m) => m.id === checked.targetSkillId)
    if (!target) return { ok: false, code: 'unavailable' }
    return {
      ok: true,
      normalizedAction: { ...action, targetSkillId: checked.targetSkillId, guidance: checked.guidance },
      summary: `Save companion guidance for ${checked.targetSkillId}`,
      consequences: 'Stores separate fingerprint-bound guidance without modifying the original skill.',
      companionTarget: {
        targetSkillId: checked.targetSkillId,
        fingerprint: fingerprintContent(target.content),
        guidance: checked.guidance,
        triggerTerms: checked.triggerTerms,
      },
    }
  }

  const existingComp = skills.getCompanion(resolvedScope, action.targetSkillId)
  const target = manualSkills.find((m) => m.id === action.targetSkillId)
  if (!existingComp || !target) return { ok: false, code: 'unavailable' }
  return {
    ok: true,
    normalizedAction: action,
    summary: `Revalidate companion for ${action.targetSkillId}`,
    consequences: 'Binds companion guidance to the updated manual skill fingerprint.',
    companionTarget: {
      targetSkillId: action.targetSkillId,
      fingerprint: fingerprintContent(target.content),
      guidance: existingComp.guidance,
      triggerTerms: existingComp.triggerTerms,
    },
  }
}

export function commitSkillAction(deps: {
  skills: SkillStore
  skillsRoot: string
  resolvedScope: string
  action: SkillApprovalAction
  validatedSkill?: { draft: ValidatedSkillDraft; markdown: string; contentHash: string }
  companionTarget?: { targetSkillId: string; fingerprint: string; guidance: string; triggerTerms: string[] }
  nowMs: number
}): {
  skillSettings?: SkillSettings
  skill?: SkillRecord
  skillVersion?: SkillVersionRecord
  companion?: SkillCompanionRecord
  reloadSkills?: boolean
} | null {
  const { skills, skillsRoot, resolvedScope, action, validatedSkill, companionTarget, nowMs } = deps

  if (action.type === 'skill.settings') {
    const skillSettings = skills.updateSkillSettings(resolvedScope, action.evolutionMode, nowMs)
    return { skillSettings }
  }

  if (action.type === 'skill.save') {
    if (!validatedSkill) return null
    const mode = skills.getSkillSettings(resolvedScope).evolutionMode
    const activate = mode === 'automatic'
    const saved = skills.saveSkillVersion(
      {
        scope: resolvedScope,
        skillId: validatedSkill.draft.skillId,
        name: validatedSkill.draft.name,
        description: validatedSkill.draft.description,
        content: validatedSkill.markdown,
        contentHash: validatedSkill.contentHash,
        triggerText: validatedSkill.draft.triggerText,
        prerequisites: validatedSkill.draft.prerequisites,
        workflow: validatedSkill.draft.workflow,
        exceptions: validatedSkill.draft.exceptions,
        verification: validatedSkill.draft.verification,
        positiveExamples: validatedSkill.draft.positiveExamples,
        negativeExamples: validatedSkill.draft.negativeExamples,
        evidenceRefs: validatedSkill.draft.evidenceRefs,
        diffSummary: validatedSkill.draft.diffSummary,
        sourceProcedureId: validatedSkill.draft.sourceProcedureId,
        activate,
      },
      nowMs,
    )
    if (activate) {
      publishSkillAtomically(skillsRoot, resolvedScope, saved.skill.skillId, validatedSkill.markdown)
    } else {
      stageSkillDraft(skillsRoot, resolvedScope, saved.skill.skillId, saved.version.version, validatedSkill.markdown)
    }
    return { skill: saved.skill, skillVersion: saved.version, reloadSkills: activate }
  }

  if (action.type === 'skill.promote') {
    const promoted = skills.promoteSkillVersion(resolvedScope, action.skillId, action.version, nowMs)
    if (!promoted || !promoted.activeContent) return null
    publishSkillAtomically(skillsRoot, resolvedScope, promoted.skillId, promoted.activeContent.content)
    return { skill: promoted, reloadSkills: true }
  }

  if (action.type === 'skill.rollback') {
    const res = skills.rollbackSkill(resolvedScope, action.skillId, action.targetVersion, nowMs)
    if (!res) return null
    if (res.action === 'rolled_back' && res.skill.activeContent) {
      publishSkillAtomically(skillsRoot, resolvedScope, res.skill.skillId, res.skill.activeContent.content)
    } else {
      removePublishedSkill(skillsRoot, resolvedScope, res.skill.skillId)
    }
    return { skill: res.skill, reloadSkills: true }
  }

  if (action.type === 'skill.disable') {
    const disabled = skills.disableSkill(resolvedScope, action.skillId, nowMs)
    if (!disabled) return null
    removePublishedSkill(skillsRoot, resolvedScope, disabled.skillId)
    return { skill: disabled, reloadSkills: true }
  }

  if (action.type === 'skill.evaluate') {
    const res = skills.recordEvaluation({
      scope: resolvedScope,
      skillId: action.skillId,
      version: action.version,
      source: action.source,
      outcome: action.outcome,
      note: action.note,
      nowMs,
    })
    if (res.rollback) {
      if (res.rollback.action === 'rolled_back' && res.rollback.skill.activeContent) {
        publishSkillAtomically(
          skillsRoot,
          resolvedScope,
          res.rollback.skill.skillId,
          res.rollback.skill.activeContent.content,
        )
      } else {
        removePublishedSkill(skillsRoot, resolvedScope, res.rollback.skill.skillId)
      }
      return { skill: res.rollback.skill, reloadSkills: true }
    }
    return { skill: skills.getSkillBySkillId(resolvedScope, action.skillId) }
  }

  if (action.type === 'skill.companion.save') {
    if (!companionTarget) return null
    const companion = skills.upsertCompanion(
      {
        scope: resolvedScope,
        targetSkillId: companionTarget.targetSkillId,
        targetFingerprint: companionTarget.fingerprint,
        guidance: companionTarget.guidance,
        triggerTerms: companionTarget.triggerTerms,
      },
      nowMs,
    )
    return { companion }
  }

  if (!companionTarget) return null
  const companion = skills.revalidateCompanion(
    resolvedScope,
    companionTarget.targetSkillId,
    companionTarget.fingerprint,
    nowMs,
  )
  if (!companion) return null
  return { companion }
}
