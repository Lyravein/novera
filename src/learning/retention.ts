import type { LearningStore } from '../storage/learning-store.js'

export type RetentionResult = ReturnType<LearningStore['runRetention']>

export function runRetentionMaintenance(
  learning: Pick<LearningStore, 'runRetention'>,
  scope: string,
  worktree: string,
  nowMs = Date.now(),
): RetentionResult {
  return learning.runRetention(scope, worktree, nowMs)
}
