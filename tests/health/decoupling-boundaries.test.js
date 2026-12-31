import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkImportBoundaries } from '../../scripts/check-boundaries.mjs'
import { extractVerifiedCommandsFromHostMessages } from '../../dist/adapters/opencode/messages.js'
import { createBootstrapRunner } from '../../dist/continuity/bootstrap.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'

test('checkImportBoundaries covers new store and claim files without exemptions', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-decouple-bound-'))
  try {
    mkdirSync(join(root, 'src', 'storage'), { recursive: true })
    mkdirSync(join(root, 'src', 'claims'), { recursive: true })
    mkdirSync(join(root, 'src', 'continuity'), { recursive: true })

    writeFileSync(join(root, 'src', 'storage', 'new-store.ts'), "import { Database } from 'bun:sqlite'\n")
    writeFileSync(join(root, 'src', 'claims', 'new-claims.ts'), "import { Database } from 'bun:sqlite'\n")
    writeFileSync(join(root, 'src', 'continuity', 'new-continuity.ts'), "import type { Plugin } from '@opencode/plugin'\n")

    const violations = checkImportBoundaries(root)
    assert.equal(violations.length, 3)
    assert.ok(violations.some((v) => v.file.endsWith('src/storage/new-store.ts') && v.specifier === 'bun:sqlite'))
    assert.ok(violations.some((v) => v.file.endsWith('src/claims/new-claims.ts') && v.specifier === 'bun:sqlite'))
    assert.ok(violations.some((v) => v.file.endsWith('src/continuity/new-continuity.ts') && v.specifier === '@opencode/plugin'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractVerifiedCommandsFromHostMessages preserves session IDs, fork keys, success checks, and window filtering', () => {
  const session = { id: 's1', fork: { sessionID: 's0' } }
  const cursor = { mode: 'recent', windowStart: 1000, windowEnd: 2000 }

  const commands = extractVerifiedCommandsFromHostMessages(session, [
    { type: 'shell', shellID: 'sh-ok', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 1500 } },
    { type: 'shell', shellID: 'sh-fail', command: 'pnpm vitest', status: 'exited', exit: 1, time: { completed: 1500 } },
    { type: 'shell', shellID: 'sh-old', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 999 } },
    {
      type: 'assistant',
      id: 'm1',
      content: [
        { type: 'tool', id: 'p1', name: 'bash', state: { status: 'completed', input: { command: 'npm jest' }, metadata: { exit: 0 } } },
        { type: 'tool', id: 'p2', name: 'bash', state: { status: 'completed', input: { command: 'npm jest' }, metadata: { exit: 2 } } },
        { type: 'tool', id: 'p3', name: 'read', state: { status: 'completed', input: { command: 'npm jest' } } },
      ],
      time: { created: 1600 },
    },
  ], cursor)

  assert.equal(commands.length, 2)
  assert.deepEqual(commands[0], {
    command: 'pnpm vitest',
    kind: 'shell',
    sourceKey: 's1:sh-ok',
    forkSourceKey: 's0:sh-ok',
    taskKey: 's1',
    timestamp: 1500,
  })
  assert.deepEqual(commands[1], {
    command: 'npm jest',
    kind: 'tool',
    sourceKey: 's1:p1',
    forkSourceKey: 's0:p1',
    taskKey: 's1:m1',
    timestamp: 1600,
  })
})

test('extractVerifiedCommandsFromHostMessages allows omitted window without timestamp restriction', () => {
  const session = { id: 's1' }
  const commands = extractVerifiedCommandsFromHostMessages(session, [
    { type: 'shell', shellID: 'sh-old', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 1 } },
    { type: 'shell', shellID: 'sh-no-time', command: 'npm test', status: 'exited', exit: 0 },
    {
      type: 'assistant',
      id: 'm1',
      content: [
        { type: 'tool', id: 'p1', name: 'bash', state: { status: 'completed', input: { command: 'npm jest' }, metadata: { exit: 0 } } },
      ],
    },
  ])

  assert.deepEqual(commands, [
    {
      command: 'pnpm vitest',
      kind: 'shell',
      sourceKey: 's1:sh-old',
      forkSourceKey: undefined,
      taskKey: 's1',
      timestamp: 1,
    },
    {
      command: 'npm test',
      kind: 'shell',
      sourceKey: 's1:sh-no-time',
      forkSourceKey: undefined,
      taskKey: 's1',
    },
    {
      command: 'npm jest',
      kind: 'tool',
      sourceKey: 's1:p1',
      forkSourceKey: undefined,
      taskKey: 's1:m1',
    },
  ])
})

test('extractVerifiedCommandsFromHostMessages accepts minimal window and keeps inclusive edges', () => {
  const session = { id: 's1' }
  const window = { mode: 'recent', windowStart: 1000, windowEnd: 2000 }
  const commands = extractVerifiedCommandsFromHostMessages(session, [
    { type: 'shell', shellID: 'sh-start', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 1000 } },
    { type: 'shell', shellID: 'sh-end', command: 'pnpm vitest', status: 'exited', exit: 0, time: { created: 2000 } },
    { type: 'shell', shellID: 'sh-before', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 999 } },
    { type: 'shell', shellID: 'sh-after', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: 2001 } },
    { type: 'shell', shellID: 'sh-invalid-time', command: 'npm test', status: 'exited', exit: 0, time: { completed: Number.NaN } },
  ], window)

  assert.deepEqual(commands.map((c) => c.sourceKey), ['s1:sh-start', 's1:sh-end', 's1:sh-invalid-time'])
  assert.deepEqual(commands.map((c) => c.timestamp), [1000, 2000, undefined])
})

test('extractVerifiedCommandsFromHostMessages ignores invalid timestamps and keeps tool timestamps', () => {
  const session = { id: 's1' }
  const commands = extractVerifiedCommandsFromHostMessages(session, [
    { type: 'shell', shellID: 'sh-invalid', command: 'pnpm vitest', status: 'exited', exit: 0, time: { completed: Number.POSITIVE_INFINITY } },
    {
      type: 'assistant',
      id: 'm1',
      content: [
        { type: 'tool', id: 'p1', name: 'bash', state: { status: 'completed', input: { command: 'npm jest' }, metadata: { exit: 0 } } },
      ],
      time: { created: 1600 },
    },
  ], { mode: 'all', windowStart: 0, windowEnd: 0 })

  assert.equal(commands.length, 2)
  assert.equal('timestamp' in commands[0], false)
  assert.equal(commands[1].timestamp, 1600)
})

test('wrapBunDatabase prepare delegates to driver prepare with query statement semantics', () => {
  const calls = []
  const row = { id: 7 }
  let finalized = false
  const db = {
    prepare(sql) {
      calls.push(['prepare', sql])
      return {
        get: (...params) => {
          calls.push(['get', params])
          return row
        },
        all: (...params) => {
          calls.push(['all', params])
          return [row]
        },
        finalize: () => {
          finalized = true
        },
      }
    },
    query() {
      throw new Error('query should not be used by prepare')
    },
  }

  const wrapped = wrapBunDatabase(db)
  const stmt = wrapped.prepare('select * from t where id = ?')
  assert.equal(stmt.get(7), row)
  assert.deepEqual(stmt.all(7), [row])
  assert.equal(typeof stmt.finalize, 'function')
  stmt.finalize()
  assert.deepEqual(calls, [
    ['prepare', 'select * from t where id = ?'],
    ['get', [7]],
    ['all', [7]],
  ])
  assert.equal(finalized, true)
})

test('createBootstrapRunner uses injected extractSessionCommands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-decouple-run-'))
  try {
    const worktree = root
    const nowMs = 1_750_000_000_000
    const committed = []
    let cursorState = null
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
          updatedAt: nowMs,
        }
        return cursorState
      },
      setImportStatus: (_s, _w, status) => {
        cursorState = { ...cursorState, status }
        return cursorState
      },
      isSessionSeen: () => false,
      hasObservationOrExclusion: () => false,
      recordSessionBatchProgress: (input) => {
        if (input.nextCursor !== undefined) cursorState.nextCursor = input.nextCursor
        if (input.status !== undefined) cursorState.status = input.status
        return cursorState
      },
    }

    let extractorCalls = 0
    const runner = createBootstrapRunner({
      scope: { id: '11111111-1111-4111-8111-111111111111', hostProjectId: 'p', canonicalRoot: worktree, directory: worktree },
      continuity,
      memory: () => ({ prepare: (entry) => () => { committed.push(entry); return true } }),
      privateStore: { nextFactRevision: () => 1 },
      listSessions: async () => ({
        data: [{ id: 's1', location: { directory: worktree }, time: { updated: nowMs - 100 } }],
        cursor: { next: null },
      }),
      getSessionContext: async () => [],
      extractSessionCommands: () => {
        extractorCalls++
        return [{ command: 'pnpm vitest', kind: 'tool', sourceKey: 's1:1', taskKey: 's1' }]
      },
      isBusy: () => false,
      now: () => nowMs,
    })

    runner.startImport('recent')
    const res = await runner.runBatch()
    assert.equal(extractorCalls, 1)
    assert.equal(res.importedInBatch, 2)
    assert.equal(committed.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
