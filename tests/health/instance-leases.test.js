import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import server from '@lyravein/novera'
import { extractVerifiedCommandsFromHostMessages } from '../../dist/adapters/opencode/messages.js'
import { createBootstrapRunner } from '../../dist/continuity/bootstrap.js'
import { resetOperationalLogForTests } from '../../dist/diagnostics/logger.js'
import { createIdleLearningScheduler } from '../../dist/learning/scheduler.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { resolveDataDir } from '../../dist/storage/fs-guard.js'
import { createLeaseStore } from '../../dist/storage/lease-store.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

function createShim(raw) {
  function prepare(sql) {
    const stmt = raw.prepare(sql)
    return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p), finalize() {} }
  }
  return {
    prepare, query: prepare,
    close: () => raw.close(),
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => ({
      immediate() {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          raw.exec('COMMIT')
          return result
        } catch (error) {
          raw.exec('ROLLBACK')
          throw error
        }
      },
    }),
  }
}

test('per-scope LeaseStore isolates scopes, supports renew, and expires stale leases', () => {
  const raw = new DatabaseSync(':memory:')
  const db = wrapBunDatabase(createShim(raw))
  for (const sql of MIGRATIONS) db.exec(sql)

  const leases = createLeaseStore(db)
  const scopeA = '11111111-1111-4111-8111-111111111111'
  const scopeB = '22222222-2222-4222-8222-222222222222'

  assert.equal(leases.tryAcquire(scopeA, 'win-1', 1000, 5000), true)
  assert.equal(leases.tryAcquire(scopeA, 'win-2', 1000, 5500), false)
  assert.equal(leases.renew(scopeA, 'win-2', 1000, 5500), false)
  assert.equal(leases.renew(scopeA, 'win-1', 1000, 5500), true)
  // win-1 renewed until 6500; win-2 still blocked at 6001, succeeds at 6501
  assert.equal(leases.tryAcquire(scopeA, 'win-2', 1000, 6001), false)
  assert.equal(leases.tryAcquire(scopeB, 'win-2', 1000, 5500), true)
  assert.equal(leases.tryAcquire(scopeA, 'win-2', 1000, 6501), true)
  leases.release(scopeA, 'win-2')
  assert.equal(leases.tryAcquire(scopeA, 'win-1', 1000, 6502), true)
  raw.close()
})

test('createIdleLearningScheduler coordinates per-scope leases across owners without starving other scopes', async () => {
  const raw = new DatabaseSync(':memory:')
  const db = wrapBunDatabase(createShim(raw))
  for (const sql of MIGRATIONS) db.exec(sql)
  const leaseStore = createLeaseStore(db)

  const scopeA = '11111111-1111-4111-8111-111111111111'
  const scopeB = '22222222-2222-4222-8222-222222222222'
  let nowMs = 100_000
  let runCountA = 0
  let runCountB = 0
  let paused = false
  const flushed = []

  const mkDeps = (scope, owner, onRun) => ({
    scope,
    worktree: '/tmp/proj',
    learning: {
      getSettings: () => ({
        scope, inferenceMode: 'offline', customModel: null, paused, localOnlyDisclosure: false, updatedAt: 0,
      }),
      listJobs: () => [{ id: 'j1', status: 'queued' }],
      runRetention: () => ({ archivedCandidates: 0, purgedEpisodes: 0, purgedCheckpoints: 0, purgedNotices: 0, purgedJobs: 0 }),
    },
    reflection: {
      processPending: async () => {
        onRun()
        return { processed: 1, completed: 1, deferred: 0, cancelled: 0, modelCalls: 0 }
      },
    },
    privateStore: { runImmediate: (fn) => fn() },
    isBusy: () => false,
    leaseStore,
    flushPendingRetrievalBuffers: () => flushed.push(scope),
    leaseOwner: owner,
    leaseTtlMs: 5_000,
    now: () => nowMs,
  })

  // Hold scopeA lease externally as owner-1
  assert.equal(leaseStore.tryAcquire(scopeA, 'owner-1', 5_000, nowMs), true)

  const schedA = createIdleLearningScheduler(mkDeps(scopeA, 'owner-2', () => { runCountA++ }))
  const schedB = createIdleLearningScheduler(mkDeps(scopeB, 'owner-2', () => { runCountB++ }))

  // owner-2 is blocked on scopeA, but scopeB runs unimpeded
  await schedA.runNow()
  await schedB.runNow()
  assert.equal(runCountA, 0)
  assert.equal(runCountB, 1)
  assert.deepEqual(flushed, [scopeB])

  // Release owner-1 on scopeA -> owner-2 acquires, runs, and releases
  leaseStore.release(scopeA, 'owner-1')
  paused = true
  await schedA.runNow()
  assert.deepEqual(flushed, [scopeB])
  paused = false
  await schedA.runNow()
  assert.deepEqual(flushed, [scopeB, scopeA])
  assert.equal(runCountA, 1)
  assert.equal(leaseStore.tryAcquire(scopeA, 'owner-1', 5_000, nowMs), true)

  schedA.dispose()
  schedB.dispose()
  raw.close()
})

test('server setup guard keys on (pid, canonicalDirectory) and cleans up duplicate reload idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-guard-'))
  const dirA = join(root, 'a')
  const dirB = join(root, 'b')
  const logHome = join(root, 'data')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  mkdirSync(logHome, { recursive: true })
  const prevXdg = process.env.XDG_DATA_HOME
  const prevLocal = process.env.LOCALAPPDATA
  process.env.XDG_DATA_HOME = logHome
  process.env.LOCALAPPDATA = logHome
  resetOperationalLogForTests()

  const disposed = []
  const makeCtx = (dir, tag) => ({
    location: { directory: dir },
    rpc: {
      async register(_c, _h) {
        return { async dispose() { disposed.push(tag) } }
      },
    },
  })

  try {
    const closeA1 = await server.setup(makeCtx(dirA, 'A1'))
    const closeB1 = await server.setup(makeCtx(dirB, 'B1'))
    // Duplicate setup on dirA triggers clean teardown of A1 without touching B1
    const closeA2 = await server.setup(makeCtx(dirA, 'A2'))
    assert.deepEqual(disposed, ['A1'])
    await closeA2()
    await closeB1()
    // Calling stale closeA1 again is a no-op and must not double-dispose or touch other keys
    await closeA1()
    assert.deepEqual(disposed, ['A1', 'A2', 'B1'])
  } finally {
    resetOperationalLogForTests()
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocal
    rmSync(root, { recursive: true, force: true })
  }
})

test('createBootstrapRunner acquires, renews, and releases per-scope leases and defers when held', async () => {
  const raw = new DatabaseSync(':memory:')
  const db = wrapBunDatabase(createShim(raw))
  for (const sql of MIGRATIONS) db.exec(sql)
  const baseLeaseStore = createLeaseStore(db)
  let renewCalls = 0
  const leaseStore = {
    tryAcquire: (scope, owner, ttlMs, nowMs) => baseLeaseStore.tryAcquire(scope, owner, ttlMs, nowMs),
    renew: (scope, owner, ttlMs, nowMs) => {
      renewCalls++
      return baseLeaseStore.renew(scope, owner, ttlMs, nowMs)
    },
    release: (scope, owner) => baseLeaseStore.release(scope, owner),
  }

  const root = mkdtempSync(join(tmpdir(), 'novera-boot-lease-'))
  const worktree = join(root, 'wt')
  mkdirSync(worktree, { recursive: true })
  const scopeA = '11111111-1111-4111-8111-111111111111'
  const scopeB = '22222222-2222-4222-8222-222222222222'
  let nowMs = 200_000

  const makeRunner = (scopeId, owner, opts = {}) => {
    let cursorState = {
      scope: scopeId,
      worktree,
      mode: 'recent',
      windowStart: nowMs - 10_000,
      windowEnd: nowMs,
      nextCursor: null,
      status: 'idle',
      processedSessions: 0,
      skippedSessions: 0,
      importedFacts: 0,
      lastSessionId: null,
      updatedAt: nowMs,
    }
    const seen = new Set()
    let listCalls = 0
    const runner = createBootstrapRunner({
      scope: {
        id: scopeId,
        hostProjectId: 'proj-1',
        canonicalRoot: worktree,
        directory: worktree,
      },
      continuity: {
        getImportCursor: () => cursorState,
        initImportCursor: () => cursorState,
        setImportStatus: (_s, _w, status) => {
          cursorState = { ...cursorState, status }
          return cursorState
        },
        isSessionSeen: (_s, sid) => seen.has(sid),
        hasObservationOrExclusion: () => false,
        recordSessionBatchProgress: (input) => {
          if (input.sessionId && input.outcome && !seen.has(input.sessionId)) {
            seen.add(input.sessionId)
            if (input.outcome === 'processed') cursorState.processedSessions += 1
            else cursorState.skippedSessions += 1
          }
          if (input.nextCursor !== undefined) cursorState.nextCursor = input.nextCursor
          if (input.status !== undefined) cursorState.status = input.status
          return cursorState
        },
      },
      memory: () => ({ prepare: () => () => true }),
      privateStore: { nextFactRevision: () => 1 },
      listSessions: async () => {
        listCalls++
        if (opts.onList) opts.onList()
        return {
          data: [{ id: `s-${scopeId.slice(0, 4)}`, location: { directory: worktree }, time: { updated: nowMs - 100 } }],
          cursor: { next: null },
        }
      },
      getSessionContext: async () => {
        if (opts.onContext) opts.onContext()
        return []
      },
      extractSessionCommands: extractVerifiedCommandsFromHostMessages,
      isBusy: () => false,
      leaseStore,
      leaseOwner: owner,
      leaseTtlMs: 5_000,
      now: () => nowMs,
    })
    return { runner, getListCalls: () => listCalls, getStatus: () => cursorState.status }
  }

  try {
    // External owner holds scopeA lease -> runnerA defers without listing sessions
    assert.equal(baseLeaseStore.tryAcquire(scopeA, 'owner-1', 5_000, nowMs), true)
    const a = makeRunner(scopeA, 'owner-2')
    const b = makeRunner(scopeB, 'owner-2')

    const deferredRes = await a.runner.runBatch()
    assert.equal(deferredRes.deferred, true)
    assert.equal(deferredRes.processedInBatch, 0)
    assert.equal(a.getListCalls(), 0)

    // Unrelated scopeB runs unimpeded
    const bRes = await b.runner.runBatch()
    assert.equal(bRes.deferred, false)
    assert.equal(bRes.status, 'completed')
    assert.equal(bRes.processedInBatch, 1)
    assert.ok(renewCalls >= 2)

    // Release scopeA lease -> runnerA acquires, renews, completes, and releases
    baseLeaseStore.release(scopeA, 'owner-1')
    const prevRenew = renewCalls
    const aRes = await a.runner.runBatch()
    assert.equal(aRes.deferred, false)
    assert.equal(aRes.status, 'completed')
    assert.equal(aRes.processedInBatch, 1)
    assert.ok(renewCalls > prevRenew)
    assert.equal(baseLeaseStore.tryAcquire(scopeA, 'owner-1', 5_000, nowMs), true)
    baseLeaseStore.release(scopeA, 'owner-1')

    // If lease expires and is claimed mid-batch, renew fails and batch defers without completing
    const c = makeRunner(scopeA, 'owner-2', {
      onContext: () => {
        nowMs += 6_000
        assert.equal(baseLeaseStore.tryAcquire(scopeA, 'owner-1', 5_000, nowMs), true)
      },
    })
    const lostRes = await c.runner.runBatch()
    assert.equal(lostRes.deferred, true)
    assert.equal(lostRes.processedInBatch, 0)
    assert.notEqual(c.getStatus(), 'completed')
  } finally {
    rmSync(root, { recursive: true, force: true })
    raw.close()
  }
})

test('server reload and shutdown flush pending retrieval once per location even while paused', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'novera-flush-'))
  const dir = join(root, 'project')
  mkdirSync(dir)
  const env = ['XDG_DATA_HOME', 'LOCALAPPDATA', 'XDG_RUNTIME_DIR']
  const previous = env.map((key) => process.env[key])
  for (const key of env) {
    process.env[key] = join(root, key)
    mkdirSync(process.env[key], { mode: 0o700 })
  }
  resetOperationalLogForTests()
  // Exercise the real plugin setup and teardown with Node's SQLite driver.
  const source = "import { DatabaseSync } from 'node:sqlite'; " + createShim.toString() +
    ' export class Database { constructor(file) { return createShim(new DatabaseSync(file)) } }'
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'bun:sqlite') return next(specifier, context)
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
    },
  })
  const hooks = {}
  const reg = { async dispose() {} }
  const ctx = {
    location: { directory: dir, project: { id: 'fixture' } },
    rpc: { register: () => reg },
    provider: { get: () => ({ settings: { baseURL: 'http://localhost' } }) },
    session: { get: () => ({ location: { directory: dir } }), hook(name, fn) { hooks[name] = fn; return reg } },
    tool: { hook: () => reg },
  }
  const ask = async (sessionID) => {
    const event = { sessionID, system: [], model: { providerID: 'local', id: 'model' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'pytest' }] }] }
    await hooks.context(event)
    assert.match(event.system[0]?.text, /Use pytest/)
  }
  let close, raw
  t.after(async () => {
    await close?.()
    raw?.close()
    hook.deregister()
    resetOperationalLogForTests()
    env.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    })
    rmSync(root, { recursive: true, force: true })
  })
  close = await server.setup(ctx)
  assert.equal(typeof hooks.context, 'function')
  raw = new DatabaseSync(join(resolveDataDir(), 'novera.db'))
  raw.exec("INSERT INTO learning_settings SELECT id, 'offline', NULL, 1, 0, 1 FROM projects")
  raw.exec("INSERT INTO procedures SELECT 'p1', id, 'pytest', 'test-run', 'Tests', 'Use pytest', '[\"pytest\"]', 'project', 'active', .9, 3, 0, 0, 1, 1, 1 FROM projects")
  const counts = () => ['retrieval_metrics', 'proactive_notices'].map((table) =>
    raw.prepare('SELECT count(*) AS n FROM ' + table).get().n)
  await ask('first')
  assert.deepEqual(counts(), [0, 0])
  close = await server.setup(ctx)
  assert.deepEqual(counts(), [1, 1])
  await ask('second')
  await close()
  await close()
  assert.deepEqual(counts(), [2, 2])
})
