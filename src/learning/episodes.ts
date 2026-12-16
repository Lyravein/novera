import type { LearningStore } from '../storage/learning-store.js'
import { exeName, extractVerifiedProjectFacts, tokenizeCommandSegments } from './capture.js'

export type SignalCategory =
  | 'test-run'
  | 'pkg-install'
  | 'build'
  | 'lint'
  | 'typecheck'
  | 'format'
  | 'migrate'
  | 'git'
  | 'container'

export type NormalizedSignal = {
  category: SignalCategory
  toolTag: string
  triggerTerms: string[]
}

const JS_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const EXEC_WRAPPERS = new Set(['npx', 'pnpx', 'bunx'])
const GIT_SUBCOMMANDS = new Set(['rebase', 'merge', 'cherry-pick', 'bisect', 'submodule', 'worktree', 'push', 'pull', 'fetch'])

function classifySegment(cmd: string, next?: string, third?: string): NormalizedSignal | undefined {
  const effective = EXEC_WRAPPERS.has(cmd) && next ? next : cmd
  const arg = EXEC_WRAPPERS.has(cmd) ? third : next

  if (
    (JS_MANAGERS.has(cmd) && (next === 'install' || next === 'ci' || next === 'add' || next === 'remove')) ||
    (cmd === 'uv' && (next === 'sync' || next === 'add' || next === 'pip')) ||
    (cmd === 'poetry' && (next === 'install' || next === 'add')) ||
    (cmd === 'cargo' && (next === 'add' || next === 'update')) ||
    (cmd === 'go' && next === 'mod')
  ) {
    return {
      category: 'pkg-install',
      toolTag: `manager:${cmd}`,
      triggerTerms: ['install', 'package', 'dependency', cmd],
    }
  }

  if (
    (JS_MANAGERS.has(cmd) && (next === 'build' || (next === 'run' && third === 'build'))) ||
    ((cmd === 'cargo' || cmd === 'go') && next === 'build') ||
    effective === 'vite' ||
    effective === 'esbuild' ||
    effective === 'webpack' ||
    cmd === 'make' ||
    cmd === 'cmake'
  ) {
    return {
      category: 'build',
      toolTag: `builder:${effective}`,
      triggerTerms: ['build', 'compile', effective],
    }
  }

  if (effective === 'tsc' || cmd === 'mypy' || cmd === 'pyright' || (cmd === 'cargo' && next === 'check')) {
    const tag = cmd === 'cargo' ? 'cargo-check' : effective
    return {
      category: 'typecheck',
      toolTag: `tool:${tag}`,
      triggerTerms: ['typecheck', tag],
    }
  }

  if (
    effective === 'eslint' ||
    (effective === 'biome' && (arg === 'lint' || arg === 'check')) ||
    (cmd === 'ruff' && next === 'check') ||
    effective === 'oxlint' ||
    cmd === 'flake8' ||
    cmd === 'pylint' ||
    (cmd === 'cargo' && next === 'clippy') ||
    (cmd === 'go' && next === 'vet') ||
    cmd === 'golangci-lint'
  ) {
    const tag = cmd === 'cargo' ? 'clippy' : cmd === 'go' ? 'go-vet' : effective
    return {
      category: 'lint',
      toolTag: `tool:${tag}`,
      triggerTerms: ['lint', tag],
    }
  }

  if (
    effective === 'prettier' ||
    (effective === 'biome' && arg === 'format') ||
    (cmd === 'ruff' && next === 'format') ||
    cmd === 'black' ||
    (cmd === 'cargo' && next === 'fmt') ||
    cmd === 'gofmt'
  ) {
    const tag = cmd === 'cargo' ? 'rustfmt' : effective
    return {
      category: 'format',
      toolTag: `tool:${tag}`,
      triggerTerms: ['format', tag],
    }
  }

  if (
    (effective === 'prisma' && (arg === 'migrate' || arg === 'db')) ||
    effective === 'drizzle-kit' ||
    cmd === 'alembic' ||
    cmd === 'goose' ||
    (cmd === 'sqlx' && next === 'migrate')
  ) {
    return {
      category: 'migrate',
      toolTag: `tool:${effective}`,
      triggerTerms: ['migrate', 'schema', effective],
    }
  }

  if (cmd === 'git' && next && GIT_SUBCOMMANDS.has(next)) {
    return {
      category: 'git',
      toolTag: `git:${next}`,
      triggerTerms: ['git', next],
    }
  }

  if (
    ((cmd === 'docker' || cmd === 'podman') && (next === 'build' || next === 'compose' || next === 'run' || next === 'up')) ||
    cmd === 'docker-compose'
  ) {
    return {
      category: 'container',
      toolTag: `tool:${cmd}`,
      triggerTerms: ['container', cmd],
    }
  }

  return undefined
}

/**
 * Classify a shell or tool command into a closed normalized category and tool tag,
 * discarding raw arguments, file paths, outputs, and env assignments.
 */
export function classifyCommandSignal(command: string): NormalizedSignal | undefined {
  const segments = tokenizeCommandSegments(command)
  if (segments.length === 0) return undefined

  const facts = extractVerifiedProjectFacts(command)
  if (facts.runner) {
    return {
      category: 'test-run',
      toolTag: `runner:${facts.runner}`,
      triggerTerms: ['test', 'tests', 'runner', facts.runner],
    }
  }

  for (const tokens of segments) {
    const cmd = exeName(tokens[0])
    const next = tokens.length > 1 ? exeName(tokens[1]) : undefined
    const third = tokens.length > 2 ? exeName(tokens[2]) : undefined
    const sig = classifySegment(cmd, next, third)
    if (sig) return sig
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
  allowUnattributedReuseCredit?: boolean
}): { enqueuedReflection: boolean } {
  const { learning, scope, worktree, taskKey, source, command, succeeded } = deps
  const nowMs = deps.nowMs ?? Date.now()
  if (learning.getSettings(scope).paused) return { enqueuedReflection: false }
  if (learning.isSourceExcluded(scope, source)) return { enqueuedReflection: false }

  const signal = classifyCommandSignal(command)
  if (!signal) return { enqueuedReflection: false }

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
    return { enqueuedReflection: false }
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
    const res = learning.enqueueJob({
      scope,
      workKey,
      kind: 'reflect',
      payload,
      scopeGeneration: learning.scopeGeneration(scope),
      nowMs,
    })
    return { enqueuedReflection: res.enqueued }
  }

  if (deps.allowUnattributedReuseCredit === true) {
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
  return { enqueuedReflection: false }
}
