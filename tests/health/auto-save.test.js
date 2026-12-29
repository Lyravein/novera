import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { deterministicUuid } from '../../dist/learning/capture.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { memorySchema, scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'

const scope = '11111111-1111-4111-8111-111111111111'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'novera-auto-save-'))
  const worktree = realpathSync(root)
  const raw = new DatabaseSync(join(root, 'test.db'))
  t.after(() => {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  })
  raw.exec('PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) raw.exec(sql)
  const shim = {
    query: (sql) => raw.prepare(sql),
    prepare: (sql) => {
      const statement = raw.prepare(sql)
      return {
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
        run: (...params) => statement.run(...params),
        finalize() {},
      }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => ({
      immediate(...args) {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const result = fn(...args)
          raw.exec('COMMIT')
          return result
        } catch (error) {
          raw.exec('ROLLBACK')
          throw error
        }
      },
    }),
  }
  const privateStore = createPrivateStore(shim)
  const memory = scopedMemory(shim)(scope)
  const backupStore = createBackupStore(shim, {
    backupsDir: () => join(root, 'backups'),
    preRestoreSnapshot: () => 'pre-restore-test.db',
  })
  return { root, worktree, raw, shim, privateStore, memory, backupStore }
}

async function lifecycleContext(t, data, onPrepare, onCommit) {
  const hooks = {}
  const registered = { async dispose() {} }
  const session = { location: { directory: data.worktree } }
  const ctx = {
    session: {
      async hook(name, fn) { hooks[name] = fn; return registered },
      async get() { return session },
    },
    tool: {
      async hook(name, fn) { hooks[name] = fn; return registered },
    },
    provider: { async get() { return { settings: { baseURL: 'http://localhost' } } } },
  }
  const diagnostics = []
  const memory = (id) => {
    const store = scopedMemory(data.shim)(id)
    if (!onPrepare && !onCommit) return store
    const prepare = store.prepare
    store.prepare = (input) => {
      if (onPrepare) onPrepare(input)
      const commit = prepare(input)
      if (!onCommit || typeof commit !== 'function') return commit
      return () => {
        onCommit()
        return commit()
      }
    }
    return store
  }
  const handle = await attachLifecycleHooks({
    ctx,
    scope: { id: scope, directory: data.worktree },
    memory,
    privateStore: data.privateStore,
    grants: createGrantStore(data.shim),
    continuity: createContinuityStore(data.shim),
    learning: createLearningStore(data.shim),
    onDiagnostic: (_, code, error) => diagnostics.push([code, error]),
  })
  t.after(async () => { await handle.dispose() })
  return { hooks, diagnostics }
}

async function shellLifecycleContext(t, data, { onPrepare, onCommit, id = 'sh-1' } = {}) {
  const hooks = {}
  const registered = { async dispose() {} }
  let shellDone
  const shellProcessed = new Promise((resolve) => { shellDone = resolve })
  const ctx = {
    session: {
      async hook(name, fn) { hooks[name] = fn; return registered },
      async get() { return { location: { directory: data.worktree } } },
    },
    tool: { async hook() { return registered } },
    provider: { async get() { return { settings: { baseURL: 'http://localhost' } } } },
    event: {
      async *subscribe(opts) {
        yield {
          type: 'session.shell.ended',
          data: { sessionID: 'sess-shell', shell: { id, command: 'npx vitest run', status: 'exited', exit: 0 } },
        }
        shellDone()
        await new Promise((resolve) => opts.signal.addEventListener('abort', resolve, { once: true }))
      },
    },
  }
  const diagnostics = []
  const memory = (scopeId) => {
    const store = scopedMemory(data.shim)(scopeId)
    if (!onPrepare && !onCommit) return store
    const prepare = store.prepare
    store.prepare = (input) => {
      if (onPrepare) onPrepare(input)
      const commit = prepare(input)
      if (!onCommit || typeof commit !== 'function') return commit
      return () => {
        onCommit()
        return commit()
      }
    }
    return store
  }
  const handle = await attachLifecycleHooks({
    ctx,
    scope: { id: scope, directory: data.worktree },
    memory,
    privateStore: data.privateStore,
    grants: createGrantStore(data.shim),
    continuity: createContinuityStore(data.shim),
    learning: createLearningStore(data.shim),
    onDiagnostic: (_, code, error) => diagnostics.push([code, error]),
  })
  t.after(async () => { await handle.dispose() })
  await shellProcessed
  await new Promise((resolve) => setTimeout(resolve, 0))
  return { hooks, diagnostics }
}

function assertNoAutoSaveRows(data) {
  for (const table of ['pending', 'observations', 'evidence', 'memories']) {
    assert.equal(
      data.raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE scope=?`).get(scope).n,
      0,
      `${table} should have no rows`,
    )
  }
}

function askChat(data, queryText = 'runner') {
  const retriever = createContextRetriever({
    privateStore: data.privateStore,
    grants: { policyRevision: () => 0, canDisclose: () => true },
  })
  return retriever.retrieveForChat({
    projectScope: scope,
    sessionId: 'sess-chat',
    worktree: data.worktree,
    queryText,
    destination: 'local/model',
    isApprovedLocal: true,
  })
}

function toolEvent(command, { exit = 0, status = 'completed', id = 'call-1' } = {}) {
  return {
    sessionID: 'sess-1',
    id,
    messageID: 'msg-1',
    tool: 'bash',
    input: { command },
    status,
    result: status === 'completed' ? { metadata: { exit } } : undefined,
  }
}

test('auto-save learns only successful real runner invocations and ignores mentions', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  assert.equal(typeof hooks['execute.after'], 'function')

  await hooks['execute.after'](toolEvent('pytest', { exit: 1, id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)

  await hooks['execute.after'](toolEvent('python3 -m pytest tests/', { id: 'call-2' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: pytest')

  await hooks['execute.after'](toolEvent('npx vitest run', { exit: 2, id: 'call-3' }))
  await hooks['execute.after'](toolEvent('echo vitest', { id: 'call-4' }))
  await hooks['execute.after'](toolEvent('cat vitest.config.ts', { id: 'call-5' }))
  await hooks['execute.after'](toolEvent("cat <<'EOF'\npytest\nEOF", { id: 'call-6' }))
  await hooks['execute.after'](toolEvent('npm install vitest', { id: 'call-7' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: pytest')
  assert.deepEqual(diagnostics, [])
})

test('auto-save does not overwrite a manual runner decision and later manual edits still work', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')

  data.privateStore.runImmediate(() =>
    data.privateStore.edit(scope, 'runner', 'runner: pytest', 2000, { redactPrevious: false }),
  )
  const manual = data.privateStore.getByFact(scope, 'runner')
  assert.equal(manual?.body, 'runner: pytest')

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-2' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: pytest')
  const rows = data.raw.prepare(
    'SELECT body, active FROM memories WHERE scope=? AND fact=? ORDER BY revision',
  ).all(scope, 'runner').map((row) => ({ ...row }))
  assert.equal(rows.filter((row) => row.active === 1).length, 1)
  assert.equal(rows.find((row) => row.active === 1).body, 'runner: pytest')

  data.privateStore.runImmediate(() =>
    data.privateStore.edit(scope, 'runner', 'runner: jest', 3000, { redactPrevious: false }),
  )
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: jest')

  await hooks['execute.after'](toolEvent('pytest', { id: 'call-3' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: jest')
  assert.deepEqual(diagnostics, [])
})

test('auto-save preserves a restored explicit-user runner choice for the same fact', async (t) => {
  const data = fixture(t)
  data.backupStore.applyRestore({
    scope,
    mode: 'merge',
    records: [{
      fact: 'runner',
      revision: 1,
      body: 'runner: pytest',
      kind: 'decision',
      origin: 'explicit-user',
      createdAt: 1000,
      updatedAt: 1000,
      sources: [],
    }],
  })
  const { hooks, diagnostics } = await lifecycleContext(t, data)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  const manual = data.privateStore.getByFact(scope, 'runner')
  assert.equal(manual?.body, 'runner: pytest')
  assert.equal(manual?.origin, 'explicit-user')
  assert.equal(manual?.kind, 'decision')
  const active = data.raw.prepare(
    'SELECT count(*) AS n FROM memories WHERE scope=? AND fact=? AND active=1',
  ).get(scope, 'runner').n
  assert.equal(active, 1)
  assert.deepEqual(diagnostics, [])
})

test('auto-save does not add a conflicting runner fact when the user remembered that fact', async (t) => {
  const data = fixture(t)
  data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 1000)
  const { hooks, diagnostics } = await lifecycleContext(t, data)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
  const route = () => ({ purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope })
  assert.match(data.memory.retrieve('runner', route), /runner: pytest/)
  assert.doesNotMatch(data.memory.retrieve('runner', route), /vitest/)
  assert.deepEqual(diagnostics, [])
})

test('shell event auto-save uses the same manual-decision guard', async (t) => {
  const data = fixture(t)
  data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 1000)
  let admitted
  const pending = new Promise((resolve) => { admitted = resolve })
  const hooks = {}
  const registered = { async dispose() {} }
  const ctx = {
    session: {
      async hook(name, fn) { hooks[name] = fn; return registered },
      async get() { return { location: { directory: data.worktree } } },
    },
    tool: { async hook() { return registered } },
    provider: { async get() { return { settings: { baseURL: 'http://localhost' } } } },
    event: {
      async *subscribe(opts) {
        yield {
          type: 'session.shell.ended',
          data: {
            sessionID: 'sess-shell',
            shell: { id: 'sh-1', command: 'npx vitest run', status: 'exited', exit: 0 },
          },
        }
        await new Promise((resolve) => opts.signal.addEventListener('abort', resolve, { once: true }))
      },
    },
  }
  const diagnostics = []
  const memory = (id) => {
    const store = scopedMemory(data.shim)(id)
    const prepare = store.prepare
    store.prepare = (input) => {
      admitted(input)
      return prepare(input)
    }
    return store
  }
  const handle = await attachLifecycleHooks({
    ctx,
    scope: { id: scope, directory: data.worktree },
    memory,
    privateStore: data.privateStore,
    grants: createGrantStore(data.shim),
    continuity: createContinuityStore(data.shim),
    learning: createLearningStore(data.shim),
    onDiagnostic: (_, code, error) => diagnostics.push([code, error]),
  })
  t.after(async () => { await handle.dispose() })
  const input = await Promise.race([
    pending,
    new Promise((_, reject) => setTimeout(() => reject(new Error('shell auto-save timeout')), 1000)),
  ])
  assert.equal(input.facts.runner, 'vitest')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
  assert.deepEqual(diagnostics, [])
})

test('paused learning blocks auto-save before prepare and before commit for tool and shell', async (t) => {
  const data = fixture(t)
  createLearningStore(data.shim).updateSettings(scope, { paused: true }, 1000)
  let prepared = 0
  const { hooks, diagnostics } = await lifecycleContext(t, data, () => { prepared++ })
  await hooks['execute.after'](toolEvent('python3 -m pytest tests/', { id: 'call-1' }))
  assert.equal(prepared, 0)
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
  assert.deepEqual(diagnostics, [])

  const shellData = fixture(t)
  createLearningStore(shellData.shim).updateSettings(scope, { paused: true }, 1000)
  let shellPrepared = 0
  const hooks2 = {}
  const registered = { async dispose() {} }
  let shellDone
  const shellProcessed = new Promise((resolve) => { shellDone = resolve })
  const ctx = {
    session: {
      async hook(name, fn) { hooks2[name] = fn; return registered },
      async get() { return { location: { directory: shellData.worktree } } },
    },
    tool: { async hook() { return registered } },
    provider: { async get() { return { settings: { baseURL: 'http://localhost' } } } },
    event: {
      async *subscribe(opts) {
        yield {
          type: 'session.shell.ended',
          data: { sessionID: 'sess-shell', shell: { id: 'sh-1', command: 'npx vitest run', status: 'exited', exit: 0 } },
        }
        shellDone()
        await new Promise((resolve) => opts.signal.addEventListener('abort', resolve, { once: true }))
      },
    },
  }
  const shellMemory = (id) => {
    const store = scopedMemory(shellData.shim)(id)
    const prepare = store.prepare
    store.prepare = (input) => { shellPrepared++; return prepare(input) }
    return store
  }
  const handle = await attachLifecycleHooks({
    ctx,
    scope: { id: scope, directory: shellData.worktree },
    memory: shellMemory,
    privateStore: shellData.privateStore,
    grants: createGrantStore(shellData.shim),
    continuity: createContinuityStore(shellData.shim),
    learning: createLearningStore(shellData.shim),
  })
  t.after(async () => { await handle.dispose() })
  await shellProcessed
  assert.equal(shellPrepared, 0)
  assert.equal(shellData.privateStore.getByFact(scope, 'runner'), undefined)

  const pauseData = fixture(t)
  const lifecycle = await lifecycleContext(t, pauseData, () => {
    createLearningStore(pauseData.shim).updateSettings(scope, { paused: true }, 2000)
  })
  await lifecycle.hooks['execute.after'](toolEvent('python3 -m pytest tests/', { id: 'call-2' }))
  assert.equal(pauseData.privateStore.getByFact(scope, 'runner'), undefined)
  assert.deepEqual(lifecycle.diagnostics, [])
})

test('a manual runner decision retires prior automatic runner facts atomically', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')
  const manual = data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 2000)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-2' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
  const route = () => ({ purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope })
  const surfaced = data.memory.retrieve('runner', route)
  assert.match(surfaced, /runner: pytest/)
  assert.doesNotMatch(surfaced, /vitest/)
  const active = data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1 ORDER BY body',
  ).all(scope).map((row) => ({ ...row }))
  assert.deepEqual(active, [{ fact: manual.fact, body: 'runner: pytest' }])
  const orphans = data.raw.prepare(
    `SELECT count(*) AS n FROM observations o WHERE o.scope=? AND NOT EXISTS
     (SELECT 1 FROM evidence e WHERE e.scope=o.scope AND e.source=o.source)`,
  ).get(scope).n
  assert.equal(orphans, 0)
  assert.deepEqual(diagnostics, [])
})

test('all rejected automatic facts leave no orphan observation or pending rows', (t) => {
  const data = fixture(t)
  data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 1000)
  const source = deterministicUuid('tool', 'sess-1:call-1')
  const task = deterministicUuid('task', 'sess-1:msg-1')
  const apply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source, task, revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(apply(), false)
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM observations WHERE scope=? AND source=?',
  ).get(scope, source).n, 0)
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM pending WHERE scope=? AND source=?',
  ).get(scope, source).n, 0)
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
})

test('ordinary notes and invalid decisions do not retire a manually edited automatic runner fact', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')

  data.privateStore.runImmediate(() =>
    data.privateStore.edit(scope, 'runner', 'runner: pytest', 2000, { redactPrevious: false }),
  )
  data.privateStore.remember(scope, { kind: 'note', body: 'runner: pytest' }, 3000)
  data.privateStore.remember(scope, { kind: 'decision', body: 'runner: non-decision' }, 4000)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-2' }))
  const kept = data.privateStore.getByFact(scope, 'runner')
  assert.equal(kept?.body, 'runner: pytest')
  assert.equal(kept?.origin, 'verified-project')
  assert.equal(kept?.updatedAt, 2000)
  const active = data.raw.prepare(
    'SELECT body FROM memories WHERE scope=? AND fact=? AND active=1',
  ).all(scope, 'runner').map((row) => row.body)
  assert.deepEqual(active, ['runner: pytest'])
  assert.deepEqual(diagnostics, [])
})

test('an explicit decision immediately retires conflicting automatic runner facts', async (t) => {
  const data = fixture(t)
  const managerSource = deterministicUuid('tool', 'sess-1:call-manager')
  const managerTask = deterministicUuid('task', 'sess-1:msg-manager')
  const managerApply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: managerSource, task: managerTask, revision: 1,
    facts: { manager: 'npm' },
  })
  assert.equal(managerApply(), true)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-runner' }))
  assert.match(askChat(data), /runner: vitest/)

  const manual = data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 2000)
  const immediate = askChat(data)
  assert.match(immediate, /runner: pytest/)
  assert.doesNotMatch(immediate, /vitest/)
  const active = data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1 ORDER BY fact, body',
  ).all(scope).map((row) => ({ ...row }))
  assert.deepEqual(active, [
    { fact: 'manager', body: 'manager: npm' },
    { fact: manual.fact, body: 'runner: pytest' },
  ])
  assert.equal(data.raw.prepare(
    `SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH ?`,
  ).get('"vitest"').n, 0)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-runner-2' }))
  const afterObservation = askChat(data)
  assert.match(afterObservation, /runner: pytest/)
  assert.doesNotMatch(afterObservation, /vitest/)
  assert.equal(data.raw.prepare(
    `SELECT count(*) AS n FROM observations o WHERE o.scope=? AND NOT EXISTS
     (SELECT 1 FROM evidence e WHERE e.scope=o.scope AND e.source=o.source)`,
  ).get(scope).n, 0)
  assert.deepEqual(diagnostics, [])
})

test('an explicit decision immediately retires a legacy automatic fact without memory_meta', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')
  data.raw.prepare('DELETE FROM memory_meta WHERE scope=? AND fact=?').run(scope, 'runner')

  const manual = data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 2000)
  const immediate = askChat(data)
  assert.match(immediate, /runner: pytest/)
  assert.doesNotMatch(immediate, /vitest/)
  const active = data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1',
  ).all(scope).map((row) => ({ ...row }))
  assert.deepEqual(active, [{ fact: manual.fact, body: 'runner: pytest' }])
  assert.equal(data.raw.prepare(
    `SELECT count(*) AS n FROM observations o WHERE o.scope=? AND NOT EXISTS
     (SELECT 1 FROM evidence e WHERE e.scope=o.scope AND e.source=o.source)`,
  ).get(scope).n, 0)

  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-2' }))
  const afterObservation = askChat(data)
  assert.match(afterObservation, /runner: pytest/)
  assert.doesNotMatch(afterObservation, /vitest/)
  assert.deepEqual(diagnostics, [])
})

test('explicit decision retirement rolls back atomically when remember fails', async (t) => {
  const data = fixture(t)
  const { hooks, diagnostics } = await lifecycleContext(t, data)
  await hooks['execute.after'](toolEvent('npx vitest run', { id: 'call-1' }))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')

  data.raw.exec(`
    CREATE TRIGGER fail_runner_update BEFORE UPDATE OF active ON memories
    WHEN OLD.fact='runner' BEGIN SELECT RAISE(ABORT, 'retire-failed'); END;
    CREATE TRIGGER fail_runner_delete BEFORE DELETE ON memories
    WHEN OLD.fact='runner' BEGIN SELECT RAISE(ABORT, 'retire-failed'); END;
  `)
  assert.throws(() => data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 2000))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')
  const active = data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1',
  ).all(scope).map((row) => ({ ...row }))
  assert.deepEqual(active, [{ fact: 'runner', body: 'runner: vitest' }])
  assert.equal(data.raw.prepare(
    `SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH ?`,
  ).get('"pytest"').n, 0)
  assert.match(askChat(data), /runner: vitest/)
  assert.doesNotMatch(askChat(data), /pytest/)

  data.raw.exec('DROP TRIGGER fail_runner_update; DROP TRIGGER fail_runner_delete;')
  data.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 3000)
  const recovered = askChat(data)
  assert.match(recovered, /runner: pytest/)
  assert.doesNotMatch(recovered, /vitest/)
  assert.deepEqual(diagnostics, [])
})

test('pause during prepare or before commit leaves no pending, observations, evidence or memories', async (t) => {
  const toolPrepare = fixture(t)
  const toolPrepareLifecycle = await lifecycleContext(t, toolPrepare, () => {
    createLearningStore(toolPrepare.shim).updateSettings(scope, { paused: true }, 2000)
  })
  await toolPrepareLifecycle.hooks['execute.after'](
    toolEvent('python3 -m pytest tests/', { id: 'call-pause-prepare' }),
  )
  assertNoAutoSaveRows(toolPrepare)
  assert.deepEqual(toolPrepareLifecycle.diagnostics, [])

  const toolCommit = fixture(t)
  const toolCommitLifecycle = await lifecycleContext(t, toolCommit, undefined, () => {
    createLearningStore(toolCommit.shim).updateSettings(scope, { paused: true }, 2000)
  })
  await toolCommitLifecycle.hooks['execute.after'](
    toolEvent('python3 -m pytest tests/', { id: 'call-pause-commit' }),
  )
  assertNoAutoSaveRows(toolCommit)
  assert.deepEqual(toolCommitLifecycle.diagnostics, [])

  const shellPrepare = fixture(t)
  const shellPrepareLifecycle = await shellLifecycleContext(t, shellPrepare, {
    onPrepare: () => createLearningStore(shellPrepare.shim).updateSettings(scope, { paused: true }, 2000),
  })
  assertNoAutoSaveRows(shellPrepare)
  assert.deepEqual(shellPrepareLifecycle.diagnostics, [])

  const shellCommit = fixture(t)
  const shellCommitLifecycle = await shellLifecycleContext(t, shellCommit, {
    onCommit: () => createLearningStore(shellCommit.shim).updateSettings(scope, { paused: true }, 2000),
  })
  assertNoAutoSaveRows(shellCommit)
  assert.deepEqual(shellCommitLifecycle.diagnostics, [])
})

test('cancelling auto-save clears only its own pending row', async (t) => {
  const data = fixture(t)
  const otherSource = deterministicUuid('tool', 'sess-1:other')
  data.raw.prepare('INSERT INTO pending VALUES(?,?,?)').run(scope, otherSource, 'manager')
  const lifecycle = await lifecycleContext(t, data, undefined, () => {
    createLearningStore(data.shim).updateSettings(scope, { paused: true }, 2000)
  })
  await lifecycle.hooks['execute.after'](
    toolEvent('python3 -m pytest tests/', { id: 'call-own-pending' }),
  )
  const source = deterministicUuid('tool', 'sess-1:call-own-pending')
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM pending WHERE scope=? AND source=?',
  ).get(scope, source).n, 0)
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM pending WHERE scope=? AND source=?',
  ).get(scope, otherSource).n, 1)
  for (const table of ['observations', 'evidence', 'memories']) {
    assert.equal(data.raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE scope=?`).get(scope).n, 0)
  }
  assert.deepEqual(lifecycle.diagnostics, [])
})

test('editing an explicit decision to runner pytest retires conflicting automatic runner facts', (t) => {
  const data = fixture(t)
  const apply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'edit-auto'),
    task: deterministicUuid('task', 'edit-auto'), revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(apply(), true)
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')
  const decision = data.privateStore.remember(scope, { kind: 'decision', body: 'manager: npm' }, 1000)
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')

  data.privateStore.edit(scope, decision.fact, 'runner: pytest', 2000, { redactPrevious: false })
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
  const block = askChat(data)
  assert.match(block, /runner: pytest/)
  assert.doesNotMatch(block, /vitest/)
  const active = data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1 ORDER BY body',
  ).all(scope).map((row) => ({ ...row }))
  assert.deepEqual(active, [{ fact: decision.fact, body: 'runner: pytest' }])
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH ?',
  ).get('"vitest"').n, 0)
})

test('explicit decision edit retirement rolls back atomically when edit fails', (t) => {
  const data = fixture(t)
  const apply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'edit-rollback'),
    task: deterministicUuid('task', 'edit-rollback'), revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(apply(), true)
  const decision = data.privateStore.remember(scope, { kind: 'decision', body: 'manager: npm' }, 1000)
  data.raw.exec(`
    CREATE TRIGGER fail_runner_update BEFORE UPDATE OF active ON memories
    WHEN OLD.fact='runner' BEGIN SELECT RAISE(ABORT, 'retire-failed'); END;
    CREATE TRIGGER fail_runner_delete BEFORE DELETE ON memories
    WHEN OLD.fact='runner' BEGIN SELECT RAISE(ABORT, 'retire-failed'); END;
  `)
  assert.throws(() => data.privateStore.edit(
    scope, decision.fact, 'runner: pytest', 2000, { redactPrevious: false },
  ))
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: vitest')
  assert.equal(data.raw.prepare(
    'SELECT body FROM memories WHERE scope=? AND fact=? AND active=1',
  ).get(scope, decision.fact).body, 'manager: npm')
  data.raw.exec('DROP TRIGGER fail_runner_update; DROP TRIGGER fail_runner_delete;')
  data.privateStore.edit(scope, decision.fact, 'runner: pytest', 3000, { redactPrevious: false })
  assert.equal(data.privateStore.getByFact(scope, 'runner'), undefined)
})

test('scoped forget removes metadata so edited facts can be observed again', (t) => {
  const data = fixture(t)
  const apply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'forget-edit'),
    task: deterministicUuid('task', 'forget-edit'), revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(apply(), true)
  data.privateStore.edit(scope, 'runner', 'runner: vitest', 2000, { redactPrevious: false })
  assert.notEqual(data.raw.prepare(
    'SELECT updated_at FROM memory_meta WHERE scope=? AND fact=?',
  ).get(scope, 'runner').updated_at, 0)
  data.memory.forget('runner')
  assert.equal(data.raw.prepare(
    "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='memory_meta'",
  ).get().n, 1)
  assert.equal(data.raw.prepare(
    'SELECT count(*) AS n FROM memory_meta WHERE scope=? AND fact=?',
  ).get(scope, 'runner').n, 0)
  const restore = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'forget-edit-2'),
    task: deterministicUuid('task', 'forget-edit-2'), revision: 2, facts: { runner: 'pytest' },
  })
  assert.equal(restore(), true)
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.body, 'runner: pytest')
})

test('scoped forget does not leave restored explicit metadata on a later automatic runner', (t) => {
  const data = fixture(t)
  data.backupStore.applyRestore({
    scope,
    mode: 'merge',
    records: [{
      fact: 'runner',
      revision: 1,
      body: 'runner: pytest',
      kind: 'decision',
      origin: 'explicit-user',
      createdAt: 1000,
      updatedAt: 1000,
      sources: [],
    }],
  })
  assert.equal(data.privateStore.getByFact(scope, 'runner')?.origin, 'explicit-user')
  data.memory.forget('runner')
  const apply = data.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'forget-restore'),
    task: deterministicUuid('task', 'forget-restore'), revision: 2, facts: { runner: 'vitest' },
  })
  assert.equal(apply(), true)
  const item = data.privateStore.getByFact(scope, 'runner')
  assert.equal(item?.body, 'runner: vitest')
  assert.equal(item?.kind, 'fact')
  assert.equal(item?.origin, 'verified-project')
})

test('explicit decisions ignore inherited object properties', (t) => {
  const data = fixture(t)
  const item = data.privateStore.remember(scope, { kind: 'decision', body: 'constructor: npm' }, 1000)
  assert.equal(item.kind, 'decision')
  assert.equal(item.origin, 'explicit-user')
  assert.equal(item.body, 'constructor: npm')
})

test('leading whitespace in manual decisions blocks auto-save and survives both restore modes', async (t) => {
  const whitespace = [' ', '\t', '\n', '\r\n', '\u00a0']
  for (const [index, prefix] of whitespace.entries()) {
    const data = fixture(t)
    const body = prefix + 'runner: pytest'
    data.privateStore.remember(scope, { kind: 'decision', body }, 1000)
    const { hooks, diagnostics } = await lifecycleContext(t, data)
    await hooks['execute.after'](toolEvent('npx vitest run', { id: 'ws-' + index }))
    const active = data.raw.prepare(
      'SELECT fact, body FROM memories WHERE scope=? AND active=1 ORDER BY body',
    ).all(scope).map((row) => ({ ...row }))
    assert.equal(active.length, 1, JSON.stringify(prefix))
    assert.equal(active[0].body, body, JSON.stringify(prefix))
    assert.equal(askChat(data).includes('vitest'), false)
    assert.deepEqual(diagnostics, [])
  }
  for (const mode of ['merge', 'selective']) {
    for (const prefix of ['\t', '\n', '\u00a0']) {
      const data = fixture(t)
      const body = prefix + 'runner: pytest'
      data.privateStore.remember(scope, { kind: 'decision', body }, 1000)
      data.backupStore.applyRestore({
        scope,
        mode,
        ...(mode === 'selective' ? { kinds: ['decision', 'fact'] } : {}),
        records: [restoreRecords().automatic],
      })
      const active = () => data.raw.prepare(
        'SELECT body FROM memories WHERE scope=? AND active=1 ORDER BY body',
      ).all(scope).map((row) => row.body)
      assert.deepEqual(active(), [body], mode + JSON.stringify(prefix))
      const { hooks, diagnostics } = await lifecycleContext(t, data)
      await hooks['execute.after'](toolEvent('npx vitest run', { id: `restore-${mode}-${prefix}` }))
      assert.deepEqual(active(), [body], mode + JSON.stringify(prefix))
      assert.deepEqual(diagnostics, [])
    }
  }
})

test('exported memorySchema alone supports prepare commit and retrieval without V3 tables', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'novera-memory-schema-'))
  const raw = new DatabaseSync(join(root, 'test.db'))
  t.after(() => {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  })
  raw.exec('PRAGMA foreign_keys=ON')
  raw.exec(memorySchema)
  assert.equal(raw.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='memory_meta'",
  ).get().n, 0)
  const shim = {
    query: (sql) => raw.prepare(sql),
    prepare: (sql) => {
      const statement = raw.prepare(sql)
      return {
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
        run: (...params) => statement.run(...params),
        finalize() {},
      }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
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
  const memory = scopedMemory(shim)(scope)
  const apply = memory.prepare({
    origin: 'verified-project',
    owner: scope,
    source: deterministicUuid('tool', 'v2:call-1'),
    task: deterministicUuid('task', 'v2:msg-1'),
    revision: 1,
    facts: { runner: 'pytest' },
  })
  assert.equal(apply(), true)
  const route = () => ({ purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope })
  assert.match(memory.retrieve('runner', route), /runner: pytest/)
})

function restoreRecords() {
  return {
    explicit: {
      fact: 'mem:explicit', revision: 1, body: 'runner: pytest', kind: 'decision', origin: 'explicit-user',
      createdAt: 1000, updatedAt: 1000, sources: [],
    },
    automatic: {
      fact: 'runner', revision: 1, body: 'runner: vitest', kind: 'fact', origin: 'verified-project',
      createdAt: 1000, updatedAt: 0, sources: [{ source: deterministicUuid('tool', 'restore-auto'), task: 'restore-task' }],
    },
  }
}

function activeMemories(data, owner = scope) {
  return data.raw.prepare(
    'SELECT fact, body FROM memories WHERE scope=? AND active=1 ORDER BY body',
  ).all(owner).map((row) => ({ ...row }))
}

test('merge and selective restore reconcile explicit decisions against automatic facts in both orders', (t) => {
  for (const mode of ['merge', 'selective']) {
    for (const order of ['explicit-first', 'automatic-first']) {
      const data = fixture(t)
      const records = restoreRecords()
      const list = order === 'explicit-first'
        ? [records.explicit, records.automatic]
        : [records.automatic, records.explicit]
      data.backupStore.applyRestore({
        scope, mode, ...(mode === 'selective' ? { kinds: ['decision', 'fact'] } : {}), records: list,
      })
      assert.deepEqual(activeMemories(data), [{ fact: 'mem:explicit', body: 'runner: pytest' }], mode + ' ' + order)
      const meta = data.raw.prepare(
        "SELECT count(*) AS n FROM memory_meta WHERE scope=? AND fact='runner'",
      ).get(scope).n
      assert.equal(meta, 0, mode + ' ' + order)
      const orphans = data.raw.prepare(
        `SELECT count(*) AS n FROM observations o WHERE o.scope=? AND NOT EXISTS
         (SELECT 1 FROM evidence e WHERE e.scope=o.scope AND e.source=o.source)`,
      ).get(scope).n
      assert.equal(orphans, 0, mode + ' ' + order)
    }
  }
})

test('restore reconciles against existing automatic and explicit memories in either order', (t) => {
  const first = fixture(t)
  const applyAuto = first.memory.prepare({
    origin: 'verified-project', owner: scope, source: deterministicUuid('tool', 'existing-auto'),
    task: deterministicUuid('task', 'existing-auto'), revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(applyAuto(), true)
  first.backupStore.applyRestore({ scope, mode: 'merge', records: [restoreRecords().explicit] })
  assert.deepEqual(activeMemories(first), [{ fact: 'mem:explicit', body: 'runner: pytest' }])

  const second = fixture(t)
  second.privateStore.remember(scope, { kind: 'decision', body: 'runner: pytest' }, 1000)
  second.backupStore.applyRestore({ scope, mode: 'merge', records: [restoreRecords().automatic] })
  assert.deepEqual(
    activeMemories(second).map((row) => row.body),
    ['runner: pytest'],
  )
})

test('restore preserves edited explicit choices, legacy records and unrelated scopes', (t) => {
  const data = fixture(t)
  const records = restoreRecords()
  const edited = { ...records.explicit, body: 'runner: jest', updatedAt: 2000 }
  data.backupStore.applyRestore({
    scope, mode: 'merge', records: [records.automatic, edited],
  })
  assert.deepEqual(activeMemories(data), [{ fact: 'mem:explicit', body: 'runner: jest' }])

  const other = '33333333-3333-4333-8333-333333333333'
  const otherApply = scopedMemory(data.shim)(other).prepare({
    origin: 'verified-project', owner: other, source: deterministicUuid('tool', 'other-auto'),
    task: deterministicUuid('task', 'other-auto'), revision: 1, facts: { runner: 'vitest' },
  })
  assert.equal(otherApply(), true)

  const legacyData = fixture(t)
  legacyData.raw.prepare(
    'INSERT INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,1)',
  ).run(scope, 'runner', 1, 'runner: vitest')
  legacyData.backupStore.applyRestore({ scope, mode: 'merge', records: [records.explicit] })
  assert.deepEqual(activeMemories(legacyData), [{ fact: 'mem:explicit', body: 'runner: pytest' }])
  assert.deepEqual(activeMemories(data, other), [{ fact: 'runner', body: 'runner: vitest' }])
})

test('restore reconciliation rolls back atomically with the imported records', (t) => {
  const data = fixture(t)
  const records = restoreRecords()
  data.raw.exec(`
    CREATE TRIGGER fail_restore_retire BEFORE DELETE ON memories
    WHEN OLD.fact='runner' BEGIN SELECT RAISE(ABORT, 'restore-retire-failed'); END;
  `)
  assert.throws(() => data.backupStore.applyRestore({
    scope, mode: 'merge', records: [records.explicit, records.automatic],
  }), /restore-retire-failed/)
  assert.deepEqual(activeMemories(data), [])
  assert.equal(data.raw.prepare('SELECT count(*) AS n FROM memories WHERE scope=?').get(scope).n, 0)
})
