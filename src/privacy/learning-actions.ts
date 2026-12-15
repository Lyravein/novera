import { runRetentionMaintenance, type RetentionResult } from '../learning/retention.js'
import type { InferenceMode, LearningSettings, LearningStore } from '../storage/learning-store.js'
import { validateDestination } from './filter.js'

export type LearningApprovalAction =
  | {
      type: 'settings.update'
      scopeKind: 'project'
      inferenceMode?: InferenceMode
      customModel?: string | null
      paused?: boolean
      localOnlyDisclosure?: boolean
    }
  | { type: 'procedure.invalidate'; scopeKind: 'project'; procedureId: string }
  | { type: 'retention.run'; scopeKind: 'project' }

export function isLearningAction(action: { type: string }): action is LearningApprovalAction {
  return (
    action.type === 'settings.update' ||
    action.type === 'procedure.invalidate' ||
    action.type === 'retention.run'
  )
}

export function previewLearningAction(deps: {
  learning?: LearningStore
  worktree?: string
  resolvedScope: string
  action: LearningApprovalAction
}):
  | {
      ok: true
      normalizedAction: LearningApprovalAction
      summary: string
      consequences: string
    }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' } {
  const { learning, worktree, resolvedScope, action } = deps
  if (!learning || !worktree) return { ok: false, code: 'unavailable' }

  if (action.type === 'settings.update') {
    let normalizedCustom = action.customModel
    if (typeof action.customModel === 'string') {
      const checked = validateDestination(action.customModel)
      if (!checked) return { ok: false, code: 'invalid' }
      normalizedCustom = checked
    }
    return {
      ok: true,
      normalizedAction: { ...action, customModel: normalizedCustom },
      summary: 'Update learning and privacy settings',
      consequences: 'Persists non-default inference mode, pause state, or local-only disclosure restriction.',
    }
  }

  if (action.type === 'procedure.invalidate') {
    const proc = learning.getProcedure(resolvedScope, action.procedureId)
    if (!proc || proc.status === 'invalidated') return { ok: false, code: 'unavailable' }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Invalidate procedure: ${proc.title.slice(0, 64)}`,
      consequences: 'Stops this learned procedure from surfacing in proactive chat suggestions.',
    }
  }

  return {
    ok: true,
    normalizedAction: action,
    summary: 'Run retention cleanup',
    consequences: 'Archives >30d unconfirmed candidates and purges >90d episodes and >30d completed checkpoints.',
  }
}

export function commitLearningAction(deps: {
  learning: LearningStore
  worktree: string
  resolvedScope: string
  action: LearningApprovalAction
  nowMs: number
}): {
  settings?: LearningSettings
  invalidated?: boolean
  retention?: RetentionResult
} | null {
  const { learning, worktree, resolvedScope, action, nowMs } = deps

  if (action.type === 'settings.update') {
    const settings = learning.updateSettings(
      resolvedScope,
      {
        inferenceMode: action.inferenceMode,
        customModel: action.customModel,
        paused: action.paused,
        localOnlyDisclosure: action.localOnlyDisclosure,
      },
      nowMs,
    )
    return { settings }
  }

  if (action.type === 'procedure.invalidate') {
    const invalidated = learning.invalidateProcedure(resolvedScope, action.procedureId, nowMs)
    if (!invalidated) return null
    return { invalidated }
  }

  const retention = runRetentionMaintenance(learning, resolvedScope, worktree, nowMs)
  return { retention }
}
