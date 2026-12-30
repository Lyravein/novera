import { validateMemoryBody } from '../privacy/filter.js'
import { buildSearchTerms } from '../retrieval/query.js'
import { CHECKPOINT_STATUSES, type CheckpointStatus } from '../storage/continuity-store.js'
import type { SanitizedCheckpointDraft } from './checkpoint.js'

export const SESSION_CARD_TTL_MS = 14 * 24 * 60 * 60 * 1000
const SIGNAL_TAGS: Readonly<Record<string, readonly string[]>> = {
  'test-run:runner': ['vitest', 'jest', 'pytest', 'bun-test', 'node-test', 'cargo-test', 'go-test'],
  'pkg-install:manager': ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'uv', 'poetry', 'pip'],
  'build:builder': ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'make', 'cmake', 'vite', 'esbuild', 'webpack'],
  'typecheck:tool': ['tsc', 'mypy', 'pyright', 'cargo-check'],
  'lint:tool': ['eslint', 'biome', 'ruff', 'oxlint', 'flake8', 'pylint', 'clippy', 'go-vet', 'golangci-lint'],
  'format:tool': ['prettier', 'biome', 'ruff', 'black', 'rustfmt', 'gofmt'],
  'migrate:tool': ['prisma', 'drizzle-kit', 'alembic', 'goose', 'sqlx'],
  'git:git': ['rebase', 'merge', 'cherry-pick', 'bisect', 'submodule', 'worktree', 'push', 'pull', 'fetch'],
  'container:tool': ['docker', 'podman', 'docker-compose'],
}

function signals(input: readonly string[]): string[] {
  return [...new Set(input.filter(value => {
    if (typeof value !== 'string') return false
    const split = value.lastIndexOf(':')
    const key = value.slice(0, split)
    return Object.hasOwn(SIGNAL_TAGS, key) && SIGNAL_TAGS[key]!.includes(value.slice(split + 1))
  }))].slice(0, 8)
}

export type SessionCardDraft = Omit<SanitizedCheckpointDraft, 'status'> & {
  status: CheckpointStatus
  cardKind: 'session_card'
  topicTerms: string[]
  expiresAt: number
}

/** Decision summaries must come from explicitly saved owner decision memories. */
export function buildDeterministicSessionCard(input: {
  status: CheckpointStatus
  branch?: string
  toolSignals: readonly string[]
  failedSignals: readonly string[]
  memoryRefs: readonly string[]
  decisionSummaries: readonly string[]
  modelId?: string | null
  ttlMs?: number
  nowMs?: number
}): SessionCardDraft {
  const nowMs = input.nowMs ?? Date.now()
  if (!Number.isFinite(nowMs) || nowMs < 0 || !CHECKPOINT_STATUSES.includes(input.status)) throw new Error('Invalid card state')
  const completed = signals(input.toolSignals)
  const failed = signals(input.failedSignals)
  const branch = input.branch && /^[a-z0-9][a-z0-9/_.-]{0,79}$/i.test(input.branch) && validateMemoryBody(input.branch).ok ? input.branch : undefined
  const refs = [...new Set(input.memoryRefs.filter(ref => /^[a-z0-9:_-]{1,96}$/i.test(ref)))].slice(0, 12)
  const decisions = refs.length ? [...new Set(input.decisionSummaries.filter(body =>
    typeof body === 'string' && body.length <= 200 && validateMemoryBody(body).ok))].slice(0, 8) : []
  const categories = [...new Set([...completed, ...failed].map(value => value.split(':')[0]))]
  const ttl = Number.isFinite(input.ttlMs) ? Math.max(0, Math.min(SESSION_CARD_TTL_MS, input.ttlMs!)) : SESSION_CARD_TTL_MS
  const modelId = input.modelId && input.modelId.length <= 128 && validateMemoryBody(input.modelId).ok ? input.modelId : null
  return {
    status: input.status,
    cardKind: 'session_card',
    goal: [branch ? `Session on ${branch}` : 'Session work', categories.join(', ')].filter(Boolean).join(' / '),
    currentState: input.status === 'completed' ? 'Session completed with recorded tool signals' : 'Session progress recorded',
    completedWork: completed,
    decisions,
    blockers: failed.map(signal => `Failed attempt ${signal}`),
    openTasks: [], nextSteps: [], memoryRefs: refs, modelId,
    topicTerms: buildSearchTerms([branch ?? '', ...completed, ...failed, ...decisions].join(' ').replace(/:/g, ' ')).slice(0, 16),
    expiresAt: nowMs + ttl,
  }
}
