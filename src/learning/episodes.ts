import { basename } from 'node:path'
import type { LearningStore } from '../storage/learning-store.js'
import { extractVerifiedProjectFacts } from './capture.js'

export type SignalCategory = 'test-run' | 'pkg-install' | 'build' | 'lint' | 'typecheck'

export type NormalizedSignal = {
  category: SignalCategory
  toolTag: string
  triggerTerms: string[]
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function stripBareQuotes(token: string): string {
  if (token.length >= 2) {
    const a = token[0]
    const b = token[token.length - 1]
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return token.slice(1, -1)
  }
  return token
}

function exeName(token: string): string {
  const clean = stripBareQuotes(token)
  return clean.includes('/') ? basename(clean) : clean
}

/**
 * Classify a shell or tool command into a closed normalized category and tool tag,
 * discarding raw arguments, file paths, outputs, and env assignments.
 */
export function classifyCommandSignal(command: string): NormalizedSignal | undefined {
  if (typeof command !== 'string' || !command.trim() || command.length > 4096) return undefined

  const facts = extractVerifiedProjectFacts(command)
  if (facts.runner) {
    return {
      category: 'test-run',
      toolTag: `runner:${facts.runner}`,
      triggerTerms: ['test', 'tests', 'runner', facts.runner],
    }
  }

  const segments = command.split(/&&|\|\||[;|\n]/)
  for (const rawSeg of segments) {
    const trimmed = rawSeg.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    let idx = 0
    while (idx < tokens.length) {
      const tok = stripBareQuotes(tokens[idx])
      if (ENV_ASSIGN_RE.test(tok) || tok === 'env' || tok === 'command') {
        idx++
        continue
      }
      break
    }
    if (idx >= tokens.length) continue
    const cmd = exeName(tokens[idx])
    const next = idx + 1 < tokens.length ? exeName(tokens[idx + 1]) : undefined

    if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && (next === 'install' || next === 'ci' || next === 'add')) {
      return {
        category: 'pkg-install',
        toolTag: `manager:${cmd}`,
        triggerTerms: ['install', 'package', 'dependency', cmd],
      }
    }
    if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && next === 'build') {
      return {
        category: 'build',
        toolTag: `builder:${cmd}`,
        triggerTerms: ['build', 'compile', cmd],
      }
    }
    if (cmd === 'tsc' || (cmd === 'npx' && next === 'tsc')) {
      return {
        category: 'typecheck',
        toolTag: 'tool:tsc',
        triggerTerms: ['typecheck', 'typescript', 'tsc'],
      }
    }
    if (cmd === 'eslint' || (cmd === 'npx' && next === 'eslint')) {
      return {
        category: 'lint',
        toolTag: 'tool:eslint',
        triggerTerms: ['lint', 'eslint'],
      }
    }
  }

  if (facts.manager) {
    return {
      category: 'pkg-install',
      toolTag: `manager:${facts.manager}`,
      triggerTerms: ['install', 'package', facts.manager],
    }
  }
  return undefined
}

/**
 * Observe a verified command execution outcome (success or failure), record sanitized episodes,
 * enqueue deduplicated reflection jobs on verified recovery, and demote failing procedures.
 */
export function observeCommandOutcome(deps: {
  learning: LearningStore
  scope: string
  worktree: string
  taskKey: string
  source: string
  command: string
  succeeded: boolean
  nowMs?: number
}): void {
  const { learning, scope, worktree, taskKey, source, command, succeeded } = deps
  const nowMs = deps.nowMs ?? Date.now()
  if (learning.getSettings(scope).paused) return
  if (learning.isSourceExcluded(scope, source)) return

  const signal = classifyCommandSignal(command)
  if (!signal) return

  if (!succeeded) {
    learning.recordEpisode(
      {
        scope,
        worktree,
        taskKey,
        source,
        category: signal.category,
        situation: `${signal.category} failed in project task`,
        attempted: signal.toolTag,
        failureKind: 'nonzero-exit',
        outcome: 'failed',
        verified: true,
      },
      nowMs,
    )

    const candidates = learning.listProcedures(scope, {
      statuses: ['candidate', 'active', 'quarantined'],
      limit: 20,
    })
    const expectedKey = `recovery:${signal.category}:${signal.toolTag}`
    for (const proc of candidates) {
      if (proc.key === expectedKey) {
        learning.upsertProcedureWithEvidence({
          scope,
          key: proc.key,
          category: proc.category,
          title: proc.title,
          guidance: proc.guidance,
          triggerTerms: proc.triggerTerms,
          applicability: proc.applicability,
          source,
          taskKey,
          outcome: 'failed',
          nowMs,
        })
      }
    }
    return
  }

  const failed = learning.findLatestFailedEpisode(scope, worktree, taskKey, signal.category)
  if (failed && failed.attempted !== signal.toolTag) {
    learning.markEpisodeRecovered(scope, failed.id, signal.toolTag, nowMs)
    const workKey = `reflect:${taskKey}:${signal.category}:${signal.toolTag}`
    const payload = JSON.stringify({
      category: signal.category,
      failedAttempt: failed.attempted,
      recoveryTool: signal.toolTag,
      source,
      taskKey,
      triggerTerms: signal.triggerTerms,
    })
    learning.enqueueJob({
      scope,
      workKey,
      kind: 'reflect',
      payload,
      scopeGeneration: learning.scopeGeneration(scope),
      nowMs,
    })
    return
  }

  const procKey = `recovery:${signal.category}:${signal.toolTag}`
  const existing = learning.getProcedureByKey(scope, procKey)
  if (existing && existing.status !== 'invalidated' && existing.status !== 'archived') {
    learning.upsertProcedureWithEvidence({
      scope,
      key: existing.key,
      category: existing.category,
      title: existing.title,
      guidance: existing.guidance,
      triggerTerms: existing.triggerTerms,
      applicability: existing.applicability,
      source,
      taskKey,
      outcome: 'verified',
      nowMs,
    })
  }
}
