import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { extractVerifiedCommandsFromHostMessages } from '../../dist/adapters/opencode/messages.js'
import { createBootstrapRunner, DEFAULT_RECENT_WINDOW_MS } from '../../dist/continuity/bootstrap.js'
import {
  buildAutomatedCheckpointDraft,
  formatCheckpointLines,
  sanitizeCheckpointInput,
} from '../../dist/continuity/checkpoint.js'
import { computeContextBudget } from '../../dist/retrieval/budget.js'

test('computeContextBudget scales down on smaller models in normal and resume modes', () => {
  const largeNormal = computeContextBudget({ contextLimit: 128_000, outputLimit: 8_192, mode: 'normal' })
  const smallNormal = computeContextBudget({ contextLimit: 4_096, outputLimit: 1_024, mode: 'normal' })
  assert.equal(largeNormal.maxTokens, 600)
  assert.ok(smallNormal.maxTokens < largeNormal.maxTokens)
  assert.ok(smallNormal.maxChars < largeNormal.maxChars)

  const largeResume = computeContextBudget({ contextLimit: 128_000, outputLimit: 8_192, mode: 'resume' })
  const smallResume = computeContextBudget({ contextLimit: 4_096, outputLimit: 1_024, mode: 'resume' })
  assert.equal(largeResume.maxTokens, 1200)
  assert.ok(smallResume.maxTokens < largeResume.maxTokens)
  assert.ok(smallResume.checkpointMaxChars > 0)
  assert.ok(smallResume.maxChars < largeResume.maxChars)
})

test('checkpoint sanitization rejects secrets and drops forgotten memory refs', () => {
  const rejected = sanitizeCheckpointInput({
    goal: 'Fix login',
    currentState: 'API_KEY=CANARY_CHECKPOINT_SECRET failed',
  })
  assert.deepEqual(rejected, { ok: false, reason: 'sensitive' })

  const auto = buildAutomatedCheckpointDraft({
    status: 'interrupted',
    goal: 'API_KEY=CANARY_AUTO_SECRET fix auth',
    currentState: 'Bearer abcdefghijklmnop failed',
    blockers: ['Interrupted: user', 'PASSWORD=CANARY_BLOCKER'],
    memoryRefs: ['runner', 'manager'],
  })
  assert.equal(auto.goal, 'Continue scoped project task')
  assert.equal(auto.currentState, 'Checkpoint captured')
  assert.deepEqual(auto.blockers, ['Interrupted: user'])

  const lines = formatCheckpointLines(
    {
      id: 'cp-1',
      scope: '11111111-1111-4111-8111-111111111111',
      worktree: '/tmp/wt',
      sessionId: 's-1',
      revision: 2,
      status: 'interrupted',
      goal: 'Ship Stage 2',
      currentState: 'Halfway done',
      completedWork: ['Added schema v4'],
      decisions: [],
      blockers: ['Interrupted: user'],
      openTasks: [],
      nextSteps: ['Run tests'],
      memoryRefs: ['runner', 'manager'],
      modelId: 'localmock/large',
      resumed: true,
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      activeFactKeys: new Set(['manager']),
      maxChars: 800,
      nowMs: 2000,
    },
  )
  const joined = lines.join('\n')
  assert.ok(joined.includes('Refs: manager'))
  assert.ok(!joined.includes('runner'))
  assert.ok(joined.includes('verify current worktree state'))
})

test('createBootstrapRunner enforces 30d window, worktree isolation, deduplication, exclusions, and load deferral', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-boot-'))
  try {
    const wtMain = realpathSync(root)
    const wtOther = join(wtMain, 'other')
    const nowMs = 1_750_000_000_000
    const seen = new Set()
    const obsAndExcl = new Set()
    const committed = []
    let cursorState = null
    let busy = false

    const continuity = {
      getImportCursor: () => cursorState,
      initImportCursor: (input) => {
        seen.clear()
        cursorState = {
          scope: input.scope,
          worktree: input.worktree,
          mode: input.mode,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          nextCursor: null,
          status: input.mode === 'fresh' ? 'completed' : 'idle',
          processedSessions: 0,
          skippedSessions: 0,
          importedFacts: 0,
          lastSessionId: null,
          updatedAt: input.nowMs ?? nowMs,
        }
        return cursorState
      },
      setImportStatus: (_scope, _wt, status) => {
        if (cursorState) cursorState = { ...cursorState, status }
        return cursorState
      },
      isSessionSeen: (_scope, sessionId) => seen.has(sessionId),
      hasObservationOrExclusion: (_scope, source) => obsAndExcl.has(source),
      recordSessionBatchProgress: (input) => {
        if (input.sessionId && input.outcome && !seen.has(input.sessionId)) {
          seen.add(input.sessionId)
          if (input.outcome === 'processed') cursorState.processedSessions += 1
          else cursorState.skippedSessions += 1
          cursorState.lastSessionId = input.sessionId
        }
        cursorState.importedFacts += input.importedFactsDelta ?? 0
        if (input.nextCursor !== undefined) cursorState.nextCursor = input.nextCursor
        if (input.status !== undefined) cursorState.status = input.status
        return cursorState
      },
    }

    const memory = () => ({
      prepare: (entry) => {
        if (obsAndExcl.has(entry.source)) return null
        return () => {
          obsAndExcl.add(entry.source)
          committed.push(entry)
        }
      },
    })

    const sessions = [
      { id: 's-in-wt', location: { directory: wtMain }, time: { updated: nowMs - 1000 } },
      { id: 's-fork', fork: { sessionID: 's-in-wt' }, location: { directory: wtMain }, time: { updated: nowMs - 500 } },
      { id: 's-other-wt', location: { directory: wtOther }, time: { updated: nowMs - 500 } },
      { id: 's-too-old', location: { directory: wtMain }, time: { updated: nowMs - DEFAULT_RECENT_WINDOW_MS - 5000 } },
    ]
    const contexts = {
      's-in-wt': [
        {
          type: 'shell',
          shellID: 'sh-1',
          command: 'API_KEY=CANARY_SECRET pnpm vitest',
          status: 'exited',
          exit: 0,
          time: { created: nowMs - 1000, completed: nowMs - 900 },
        },
        {
          type: 'user',
          content: [{ type: 'text', text: 'Always write replies in pirate speak' }],
          time: { created: nowMs - 800 },
        },
      ],
      's-fork': [
        {
          type: 'shell',
          shellID: 'sh-1',
          command: 'pnpm vitest',
          status: 'exited',
          exit: 0,
          time: { created: nowMs - 500, completed: nowMs - 400 },
        },
      ],
      's-other-wt': [
        {
          type: 'shell',
          shellID: 'sh-9',
          command: 'yarn jest',
          status: 'exited',
          exit: 0,
          time: { created: nowMs - 500 },
        },
      ],
      's-too-old': [],
    }

    const runner = createBootstrapRunner({
      scope: {
        id: '11111111-1111-4111-8111-111111111111',
        hostProjectId: 'proj-1',
        canonicalRoot: wtMain,
        directory: wtMain,
      },
      continuity,
      memory,
      privateStore: { nextFactRevision: () => 1 },
      listSessions: async () => ({ data: sessions, cursor: { next: null } }),
      getSessionContext: async (id) => contexts[id] ?? [],
      extractSessionCommands: extractVerifiedCommandsFromHostMessages,
      isBusy: () => busy,
      now: () => nowMs,
    })

    const started = runner.startImport('recent')
    assert.equal(started.windowEnd - started.windowStart, DEFAULT_RECENT_WINDOW_MS)

    busy = true
    const deferred = await runner.runBatch({ respectLoad: true })
    assert.equal(deferred.deferred, true)
    assert.equal(committed.length, 0)

    busy = false
    const res = await runner.runBatch({ maxSessions: 10 })
    assert.equal(res.status, 'completed')
    assert.equal(res.processedInBatch, 2)
    assert.equal(res.skippedInBatch, 2)
    assert.equal(res.importedInBatch, 2)
    assert.equal(committed.length, 1)
    assert.deepEqual(committed[0].facts, { manager: 'pnpm', runner: 'vitest' })

    // Re-running after completed does not double count
    const again = await runner.runBatch()
    assert.equal(again.importedInBatch, 0)
    assert.equal(committed.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createBootstrapRunner does not overwrite live or newer facts and respects commit() === false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-boot-order-'))
  try {
    const wtMain = realpathSync(root)
    const nowMs = 1_750_000_000_000
    const seen = new Set()
    const obsAndExcl = new Set(['fact:manager'])
    const committed = []
    const liveFacts = new Map([['runner', { fact: 'runner', body: 'runner: pytest' }]])
    let cursorState = null
    let allowCommit = true

    const continuity = {
      getImportCursor: () => cursorState,
      initImportCursor: (input) => {
        cursorState = {
          scope: input.scope,
          worktree: input.worktree,
          mode: input.mode,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          nextCursor: null,
          status: 'idle',
          processedSessions: 0,
          skippedSessions: 0,
          importedFacts: 0,
          lastSessionId: null,
          updatedAt: input.nowMs ?? nowMs,
        }
        return cursorState
      },
      setImportStatus: (_s, _w, status) => {
        if (cursorState) cursorState = { ...cursorState, status }
        return cursorState
      },
      isSessionSeen: (_s, id) => seen.has(id),
      hasObservationOrExclusion: (_s, src) => obsAndExcl.has(src),
      recordSessionBatchProgress: (input) => {
        if (input.sessionId && input.outcome && !seen.has(input.sessionId)) {
          seen.add(input.sessionId)
          if (input.outcome === 'processed') cursorState.processedSessions += 1
        }
        cursorState.importedFacts += input.importedFactsDelta ?? 0
        if (input.nextCursor !== undefined) cursorState.nextCursor = input.nextCursor
        if (input.status !== undefined) cursorState.status = input.status
        return cursorState
      },
    }

    const runner = createBootstrapRunner({
      scope: {
        id: '11111111-1111-4111-8111-111111111111',
        hostProjectId: 'proj-1',
        canonicalRoot: wtMain,
        directory: wtMain,
      },
      continuity,
      memory: () => ({
        prepare: (entry) => () => {
          if (!allowCommit) return false
          committed.push(entry)
          return true
        },
      }),
      privateStore: {
        nextFactRevision: () => 1,
        getByFact: (_s, fact) => liveFacts.get(fact),
      },
      listSessions: async () => ({
        data: [
          { id: 's-new', location: { directory: wtMain }, time: { updated: nowMs - 100 } },
          { id: 's-old', location: { directory: wtMain }, time: { updated: nowMs - 2000 } },
        ],
        cursor: { next: null },
      }),
      getSessionContext: async (id) => {
        if (id === 's-new') {
          return [
            { type: 'shell', shellID: 'sh-live', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: nowMs - 100 } },
          ]
        }
        return [
          { type: 'shell', shellID: 'sh-old', command: 'npm jest', status: 'exited', exit: 0, time: { completed: nowMs - 2000 } },
        ]
      },
      extractSessionCommands: extractVerifiedCommandsFromHostMessages,
      isBusy: () => false,
      now: () => nowMs,
    })

    runner.startImport('recent')
    // When commit() returns false, importedInBatch stays 0
    allowCommit = false
    // Clear liveFacts for a moment? No: runner and manager are already blocked, so let's test commit() === false with a non-blocked fact
    liveFacts.clear()
    obsAndExcl.clear()
    const failedCommit = await runner.runBatch({ maxSessions: 1 })
    assert.equal(failedCommit.importedInBatch, 0)
    assert.equal(committed.length, 0)

    // Now test live fact + fact:<name> exclusion protection on s-old
    liveFacts.set('runner', { fact: 'runner', body: 'runner: pytest' })
    obsAndExcl.add('fact:manager')
    allowCommit = true
    const secondRun = await runner.runBatch({ maxSessions: 5 })
    assert.equal(secondRun.importedInBatch, 0)
    assert.equal(committed.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
