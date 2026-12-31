import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { tempSqlite } from './helpers/temp-sqlite.mjs'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { buildAutomatedCheckpointDraft, extractCompactionDraft, sanitizeCheckpointInput } from '../../dist/continuity/checkpoint.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { createReflectionWorker } from '../../dist/learning/reflection.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { createAdmissionTraceStore } from '../../dist/storage/admission-store.js'
import { sessionDigest } from '../../dist/storage/admission-types.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import * as purge from '../../dist/storage/purge.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const scope = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const marker = 'SyntheticPayrollModule'
const messages = [{ role: 'user', content: [{ type: 'text', text: 'Refactor and test ' + marker }] }]

test('automated checkpoints retain categories only, manual handoffs keep validated prose', () => {
  const draft = extractCompactionDraft(messages, ['runner'])
  assert.ok(!JSON.stringify(draft).includes(marker))
  assert.match(draft.goal, /refactor/)
  assert.match(draft.goal, /test/)
  const legacy = buildAutomatedCheckpointDraft({
    status: 'compacted', goal: marker, currentState: marker, completedWork: ['Used tool: ' + marker],
    decisions: [marker], blockers: [marker], openTasks: [marker], nextSteps: [marker],
  })
  assert.equal(legacy.goal, 'Continue scoped project task')
  assert.ok(!JSON.stringify(legacy).includes(marker))
  const manual = sanitizeCheckpointInput({ goal: marker, currentState: 'work in progress' })
  assert.equal(manual.draft.goal, marker)
})

function fixture(t) {
  const { dir, file, open, defer } = tempSqlite(t, 'novera-session-', 'test.db')
  const raw = open()
  const shim = {
    query: (sql) => raw.prepare(sql),
    prepare: (sql) => raw.prepare(sql),
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => ({
      immediate() {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          raw.exec('COMMIT')
          return result
        } catch (err) {
          raw.exec('ROLLBACK')
          throw err
        }
      },
    }),
  }
  const db = wrapBunDatabase(shim)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) db.exec(sql)
  const continuity = createContinuityStore(shim)
  const learning = createLearningStore(shim)
  const privateStore = createPrivateStore(shim)
  function seed(sessionId, project = scope) {
    continuity.upsertCheckpoint({
      scope: project, worktree: dir, sessionId, status: 'open', goal: marker, currentState: marker,
      completedWork: [marker], decisions: [marker], blockers: [marker], openTasks: [marker],
      nextSteps: [marker], memoryRefs: [],
    })
    learning.recordEpisode({
      scope: project, worktree: dir, source: sessionId, taskKey: sessionId, category: 'build',
      situation: 'failure', attempted: 'npm', outcome: 'failed', verified: true,
    })
    learning.recordProactiveNotice(project, sessionId, 'notice')
    learning.upsertProcedureWithEvidence({
      scope: project, key: 'build', category: 'build', title: 'Build', guidance: 'Run build',
      triggerTerms: ['build'], applicability: 'project', source: sessionId, taskKey: sessionId, outcome: 'verified',
    })
    learning.enqueueJob({
      scope: project, workKey: sessionId, kind: 'reflect', scopeGeneration: learning.scopeGeneration(project),
      payload: JSON.stringify({ category: 'build', failedAttempt: 'npm', recoveryTool: 'bun',
        source: sessionId, taskKey: sessionId, triggerTerms: ['build'] }),
    })
  }
  const checkpoint = (id, project = scope) => continuity.getCheckpointBySession(project, dir, id)
  return { db, dir, file, open, defer, seed, continuity, learning, privateStore, checkpoint, grants: createGrantStore(shim), skills: createSkillStore(shim) }
}

test('purge isolates sessions and scopes, preserves explicit memory and reconciles shared procedures', (t) => {
  const { seed, db, learning, privateStore, checkpoint } = fixture(t)
  seed('del')
  seed('keep')
  seed('del', other)
  privateStore.remember(scope, { kind: 'note', body: 'Keep this explicit note' })
  for (const status of ['leased', 'deferred', 'completed']) {
    learning.enqueueJob({ scope, workKey: status, kind: 'reflect', scopeGeneration: 0, payload: '{"taskKey":"del"}' })
    db.run('UPDATE learning_jobs SET status=? WHERE work_key=?', [status, status])
  }
  assert.throws(() => purge.purgeSessionArtifacts(db, '', 'del'))
  assert.throws(() => purge.purgeSessionArtifacts(db, scope, ' '))
  assert.deepEqual(purge.purgeSessionArtifacts(db, scope, 'del'), {
    deletedCheckpoints: 1, deletedEpisodes: 1, cancelledJobs: 3, walPending: false,
  })
  assert.equal(checkpoint('del'), undefined)
  assert.ok(checkpoint('keep') && checkpoint('del', other))
  assert.equal(learning.countEpisodes(scope), 1)
  assert.equal(learning.countEpisodes(other), 1)
  assert.equal(learning.hasProactiveNotice(scope, 'del', 'notice'), false)
  assert.equal(learning.hasProactiveNotice(scope, 'keep', 'notice'), true)
  assert.equal(privateStore.list(scope, { limit: 10, offset: 0 }).items.length, 1)
  assert.equal(learning.getProcedureByKey(scope, 'build').verifiedTasks, 1)
  assert.equal(learning.getProcedureByKey(scope, 'build').status, 'candidate')
  assert.equal(db.query('SELECT count(*) AS n FROM learning_jobs').get().n, 3)
  assert.equal(purge.purgeSessionArtifacts(db, scope, 'del').deletedEpisodes, 0)
  purge.purgeSessionArtifacts(db, scope, 'keep')
  assert.equal(learning.getProcedureByKey(scope, 'build').status, 'invalidated')
  assert.equal(learning.getProcedureByKey(scope, 'build').lastVerifiedAt, 0)
})

test('failed deletion rolls back and a busy WAL is reported until truncation succeeds', (t) => {
  const { db, seed, checkpoint, file } = fixture(t)
  seed('del')
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON episodes BEGIN SELECT RAISE(ABORT,'stop'); END")
  assert.throws(() => purge.purgeSessionArtifacts(db, scope, 'del'), /stop/)
  assert.ok(checkpoint('del'))
  db.exec('DROP TRIGGER stop')
  const reader = new DatabaseSync(file)
  try {
    reader.exec('BEGIN; SELECT * FROM checkpoints')
    assert.equal(purge.purgeSessionArtifacts(db, scope, 'del').walPending, true)
    assert.match(formatDoctorSummary({ finding: 'ok', walPending: purge.isWalTruncatePending(db) }), /WAL cleanup pending/)
  } finally {
    reader.close()
  }
  assert.equal(purge.tryTruncateWal(db).walPending, false)
  assert.equal(purge.isWalTruncatePending(db), false)
})

test('a reflection purged during generation cannot recreate evidence', async (t) => {
  const { db, seed, learning } = fixture(t)
  seed('del')
  const worker = createReflectionWorker({
    learning, scope, isBusy: () => false, canDiscloseRemote: () => false,
    listCatalogModels: async () => [{
      id: 'local', modelID: 'local', providerID: 'ollama', enabled: true, isApprovedLocal: true,
      cost: { input: 0, output: 0 },
    }],
    generateText: async () => {
      purge.purgeSessionArtifacts(db, scope, 'del')
      return JSON.stringify({ title: 'Build', guidance: 'Run build' })
    },
  })
  const result = await worker.processPending({ maxJobs: 1 })
  assert.equal(result.modelCalls, 1)
  assert.equal(result.cancelled, 1)
  assert.equal(db.query('SELECT count(*) AS n FROM procedure_evidence').get().n, 0)
  seed('keep')
  assert.equal((await worker.processPending({ maxJobs: 1 })).completed, 1)
  assert.equal(learning.getProcedureByKey(scope, 'recovery:build:bun').verifiedTasks, 1)
})

test('lifecycle sanitizes checkpoints and purges only verified sessions, including after host deletion', async (t) => {
  const { seed, checkpoint, dir, db, continuity, privateStore, learning } = fixture(t)
  for (const id of ['del', 'rev', 'foreign', 'keep', 'legacy', 'race']) seed(id)
  const hooks = {}
  const errors = []
  const finished = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  const registered = { async dispose() {} }
  const model = { providerID: 'local', id: 'test' }
  const event = (type, sessionID) => ({ type, data: { sessionID, text: marker, reason: marker } })
  let pending
  let types
  let race = true
  const sessionPurge = purge.createSessionPurge(db)
  const purged = []
  const handle = await attachLifecycleHooks({
    ctx: {
      session: {
        async hook(name, fn) { hooks[name] = fn; return registered },
        async get({ sessionID }) {
          if (sessionID === 'del' || sessionID === 'unowned') throw new Error('missing')
          if (sessionID === 'race' && race) {
            race = false
            return lookup.promise
          }
          return { location: { directory: sessionID === 'foreign' ? tmpdir() : dir } }
        },
      },
      tool: { hook: async () => registered },
      provider: { get: async () => undefined },
      event: {
        async *subscribe(opts) {
          types = opts.types
          await hooks.compaction({ sessionID: 'legacy', messages, model })
          yield event('session.compaction.ended', 'legacy')
          yield event('session.execution.interrupted', 'interrupted')
          yield event('session.execution.started', 'del')
          yield event('session.deleted', 'del')
          yield event('session.deleted', 'del')
          yield event('session.deleted', 'foreign')
          yield event('session.execution.started', 'unowned')
          yield event('session.deleted', 'unowned')
          yield event('session.execution.succeeded', 'unowned')
          yield event('session.revert.staged', 'keep')
          yield event('session.deleted', 'invalid id')
          await hooks.compaction({ sessionID: 'rev', messages, model })
          yield event('session.revert.committed', 'rev')
          yield event('session.compaction.ended', 'rev')
          pending = hooks.compaction({ sessionID: 'race', messages, model })
          yield event('session.revert.committed', 'race')
          lookup.resolve({ location: { directory: dir } })
          await pending
          yield event('session.compaction.ended', 'race')
          finished.resolve()
          await new Promise((resolve) => opts.signal.addEventListener('abort', resolve, { once: true }))
        },
      },
    },
    scope: { id: scope, directory: dir, canonicalRoot: dir },
    sessionPurge: {
      ...sessionPurge,
      purge(project, id) {
        sessionPurge.purge(project, id)
        purged.push(id)
      },
    },
    continuity, privateStore, learning, grants: {}, memory: () => ({}),
    onDiagnostic: (_, code) => errors.push(code),
  })
  try {
    await finished.promise
    assert.ok(types.includes('session.deleted') && types.includes('session.revert.committed'))
    assert.ok(!types.includes('session.revert.staged'))
    assert.deepEqual(errors, ['event_handler_failed'])
    assert.deepEqual(purged, ['del', 'rev', 'race'])
    assert.equal(handle.activeExecutionCount(), 0)
    for (const id of ['del', 'rev', 'race']) {
      assert.equal(checkpoint(id), undefined)
      assert.equal(learning.hasProactiveNotice(scope, id, 'notice'), false)
    }
    assert.ok(checkpoint('foreign') && checkpoint('keep'))
    assert.equal(learning.countEpisodes(scope), 3)
    assert.match(checkpoint('legacy').goal, /refactor/)
    assert.equal(checkpoint('legacy').currentState, 'Session compacted; verify state before continuing')
    assert.equal(checkpoint('interrupted').currentState, 'Execution interrupted')
    for (const id of ['legacy', 'interrupted']) assert.ok(!JSON.stringify(checkpoint(id)).includes(marker))
  } finally {
    await handle.dispose()
  }
})

async function turnFixture(t, opts = {}) {
  const data = fixture(t)
  const { dir, privateStore } = data
  const otherWindow = data.open()
  const hooks = {}
  const reg = { async dispose() {} }
  const sessionID = 'turn'
  const model = { providerID: 'local', id: 'test' }
  const event = { sessionID, messages: [], model, system: [] }
  const host = { directory: dir, local: true, context: 32000 }
  let next = Promise.withResolvers()
  const ctx = {
    provider: { get: () => ({ settings: { baseURL: host.local ? 'http://localhost' : 'https://example.com' } }) },
    model: { list: () => [{ ...model, limit: { context: host.context } }] },
    session: { get: () => ({ location: { directory: host.directory } }), hook(name, fn) { hooks[name] = fn; return reg } },
    tool: { hook: () => reg },
    event: { async *subscribe({ signal }) {
      while (!signal.aborted) {
        const value = await next.promise
        next = Promise.withResolvers()
        yield value
      }
    } },
  }
  const searches = t.mock.method(privateStore, 'searchTermsWithScores')
  const admissions = []
  const errors = []
  const store = opts.withAdmission ? createAdmissionTraceStore(data.db) : undefined
  const traceBuffer = store ? createAdmissionTraceBuffer(store) : undefined
  const handle = await attachLifecycleHooks({
    ...data, ...(traceBuffer ? { traceBuffer } : {}), ctx, scope: { id: scope, directory: dir }, memory: () => ({}),
    sessionPurge: purge.createSessionPurge(data.db), onDiagnostic: (_, code) => errors.push(code),
    onAdmission: ({ trigger }) => admissions.push(trigger),
  })
  data.defer(() => handle.dispose())
  t.after(() => assert.deepEqual(errors, []))
  async function send(type, id = sessionID) {
    next.resolve({ type, data: { sessionID: id, model } })
    await new Promise((resolve) => setImmediate(resolve))
  }
  async function prompt(id, text = 'pytest runner') {
    await hooks.prompt({ sessionID, messageID: id })
    event.messages.push({ id, role: 'user', content: [{ type: 'text', text }] })
  }
  async function request(count = 1) {
    await hooks.context(event)
    assert.equal(event.system.length, count)
    return event.system[0]?.text
  }
  return { ...data, host, event, ctx, send, prompt, request, handle, otherWindow, admissions,
    count: () => searches.mock.callCount(), store, traceBuffer }
}

test('registered hooks freeze each eligible turn, abstentions and duplicate deliveries', async (t) => {
  const { prompt, request, send, event, privateStore, otherWindow, admissions, count, db } = await turnFixture(t)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest runner is enabled' })
  await prompt('u1')
  const first = await request()
  assert.match(first, /pytest runner/)
  const searches = count()
  const unrelated = privateStore.remember(scope, { kind: 'fact', body: 'A separate unrelated topic' })
  otherWindow.prepare('UPDATE memory_meta SET updated_at=updated_at+1 WHERE fact=?').run(unrelated.fact)
  db.exec('PRAGMA query_only=ON')
  for (let i = 0; i < 2; i++) {
    event.messages.push({ role: 'tool', content: [] })
    assert.equal(await request(), first)
  }
  await prompt('u1')
  assert.equal(await request(), first)
  await send('session.compaction.failed')
  assert.equal(await request(), first)
  assert.equal(count(), searches)
  db.exec('PRAGMA query_only=OFF')
  await prompt('u2')
  await request()
  await send('session.compaction.ended')
  await request()
  assert.deepEqual(admissions, ['first_turn', 'reused', 'reused', 'reused', 'reused', 'new_user_turn', 'post_compaction'])
  await prompt('u3', 'nebulax')
  await request(0)
  const before = count()
  privateStore.remember(scope, { kind: 'fact', body: 'nebulax updated' })
  event.messages.push({ role: 'tool', content: [] })
  await request(0)
  assert.equal(count(), before)
})

test('live grants, locality, ownership and source revisions gate every continuation', async (t) => {
  const { prompt, request, privateStore, grants, otherWindow, host, event, dir, learning, send, count } = await turnFixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const memory = privateStore.remember('global', { kind: 'preference', body: 'pytest runner old' })
  grants.create({ scope: 'global', purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false, expiresAt: now + 100 })
  host.local = false
  await prompt('u1')
  assert.match(await request(), /runner old/)
  event.messages.push({ role: 'tool', content: [] })
  otherWindow.prepare('UPDATE memories SET body=? WHERE fact=?').run('pytest runner changed', memory.fact)
  assert.match(await request(), /runner changed/)
  learning.updateSettings(scope, { localOnlyDisclosure: true })
  await request(0)
  learning.updateSettings(scope, { localOnlyDisclosure: false })
  await request()
  event.model.id = 'other'
  await request(0)
  event.model.id = 'test'
  await request()
  now += 100
  await request(0)
  host.local = true
  await request()
  host.context = 2048
  const before = count()
  await send('session.model.selected')
  await request()
  assert.ok(count() > before)
  host.directory = tmpdir()
  await request(0)
  host.directory = dir
  await request()
  otherWindow.prepare('UPDATE memories SET active=0 WHERE fact=?').run(memory.fact)
  await request(0)
  await send('session.deleted')
  await prompt('u2')
  privateStore.remember(scope, { kind: 'fact', body: 'pytest runner returned' })
  await request(0)
})

test('revalidation checks rendered auxiliary sources without selecting them again', async (t) => {
  const { skills, seed, dir, prompt, request, otherWindow, event, count } = await turnFixture(t)
  seed('handoff')
  skills.upsertCompanion({ scope, targetSkillId: 'pytest', targetFingerprint: 'fixture', guidance: 'Extra guidance', triggerTerms: ['pytest'] })
  mkdirSync(join(dir, 'graphify-out'))
  const graph = join(dir, 'graphify-out', 'graph.json')
  writeFileSync(graph, JSON.stringify({ nodes: [{ id: 'pytest' }] }))
  await prompt('u1', 'pytest runner ' + marker)
  const first = await request()
  assert.match(first, /handoff\/open/)
  assert.match(first, /Extra guidance/)
  assert.match(first, /graphify\/module/)
  const searches = count()
  event.messages.push({ role: 'tool', content: [] })
  assert.equal(await request(), first)
  assert.equal(count(), searches)
  otherWindow.prepare('DELETE FROM checkpoints WHERE scope=?').run(scope)
  assert.doesNotMatch(await request(), /handoff\/open/)
  otherWindow.prepare('DELETE FROM skill_companions WHERE scope=?').run(scope)
  assert.doesNotMatch(await request(), /Extra guidance/)
  rmSync(graph)
  await request(0)
})

test('checkpoint preference permissions must remain valid after the final read', async (t) => {
  const { continuity, privateStore, grants, host, admissions, prompt, request, event, dir } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'Unrelated preference body' })
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [pref.fact],
  })
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false })
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 })
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.ok(first.includes(pref.fact))
  event.messages.push({ role: 'tool', content: [] })
  const lookup = privateStore.getByFact
  t.mock.method(privateStore, 'getByFact', (project, fact) => {
    const current = lookup(project, fact)
    if (project === scope && fact === pref.fact) now += 200
    return current
  })
  const second = await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.equal(second.includes(pref.fact), false)
})

test('a moved or reverted session discards the turn and deletion rejects pending context', async (t) => {
  const { prompt, request, send, privateStore, admissions, ctx, event, handle } = await turnFixture(t)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest runner enabled' })
  await prompt('u1')
  await request()
  handle.invalidateScope(other)
  await request()
  assert.equal(admissions.at(-1), 'reused')
  handle.invalidateScope(scope)
  await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
  await send('session.moved')
  await request()
  assert.equal(admissions.at(-1), 'first_turn')
  await send('session.revert.committed')
  await request(0)
  await prompt('u2')
  await request()
  assert.equal(admissions.at(-1), 'first_turn')
  const started = Promise.withResolvers()
  const provider = Promise.withResolvers()
  ctx.provider.get = () => { started.resolve(); return provider.promise }
  const pending = request(0)
  await started.promise
  await send('session.deleted')
  provider.resolve({ settings: { baseURL: 'http://localhost' } })
  await pending
  assert.equal(event.system.length, 0)
})

test('checkpoint active memory refs revalidate expiry, data class and replacement on reuse', async (t) => {
  const { continuity, privateStore, grants, host, admissions, prompt, request, event, otherWindow, dir } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'Unrelated preference body' })
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [pref.fact],
  })
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false })
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 })
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.ok(first.includes(pref.fact))
  event.messages.push({ role: 'tool', content: [] })
  now += 100
  const second = await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.equal(second.includes(pref.fact), false)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false })
  event.messages.push({ role: 'tool', content: [] })
  const third = await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.ok(third.includes(pref.fact))
  event.messages.push({ role: 'tool', content: [] })
  otherWindow.prepare('UPDATE memories SET body=? WHERE fact=?').run('Replaced preference body', pref.fact)
  await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
  event.messages.push({ role: 'tool', content: [] })
  otherWindow.prepare("UPDATE memory_meta SET kind='fact' WHERE scope=? AND fact=?").run(scope, pref.fact)
  await request()
  assert.equal(admissions.at(-1), 'hard_invalidation')
})

test('session purge during search cannot resurrect a pending proactive notice on flush', async (t) => {
  const { learning, privateStore, prompt, request, handle, db, store, event } = await turnFixture(t, { withAdmission: true })
  for (let i = 0; i < 4; i++) {
    learning.upsertProcedureWithEvidence({
      scope, key: 'pytest', category: 'build', title: 'Pytest', guidance: 'Run pytest', triggerTerms: ['pytest'],
      applicability: 'project', source: 'seed-' + i, taskKey: 'seed-task-' + i, outcome: 'verified',
    })
  }
  const search = privateStore.searchTermsWithScores
  let purged = false
  privateStore.searchTermsWithScores = (...args) => {
    if (!purged) {
      purged = true
      purge.purgeSessionArtifacts(db, scope, 'turn')
    }
    return search(...args)
  }
  await prompt('u1', 'pytest')
  await request(0)
  assert.equal(purged, true)
  assert.equal(event.system.length, 0)
  handle.flushPendingRetrievalBuffers()
  assert.equal(db.query('SELECT count(*) AS n FROM proactive_notices WHERE scope=?').get(scope).n, 0)
  assert.deepEqual(store.listRecent(scope), [])
})

test('evicted deleted sessions require scoped pending or local notice evidence, never a foreign directory', async (t) => {
  const { event, ctx, dir, learning, otherWindow, request, send, handle, store, traceBuffer } = await turnFixture(t, { withAdmission: true })
  for (let i = 0; i < 4; i++) {
    learning.upsertProcedureWithEvidence({
      scope, key: 'pytest', category: 'build', title: 'Pytest', guidance: 'Run pytest', triggerTerms: ['pytest'],
      applicability: 'project', source: 'seed-' + i, taskKey: 'seed-task-' + i, outcome: 'verified',
    })
  }
  const setEvent = (sessionID, text) => {
    event.sessionID = sessionID
    event.system.length = 0
    event.messages = [{ id: 'msg-' + sessionID, role: 'user', content: [{ type: 'text', text }] }]
  }
  const hasTrace = (id) => traceBuffer.snapshotPending(scope).some(row => row.sessionHash === sessionDigest(scope, id))
  setEvent('turn', 'ordinary')
  await request(0)
  setEvent('notice', 'pytest')
  assert.match(await request(), /Run pytest/)
  traceBuffer.discardSession(scope, 'notice')
  learning.recordProactiveNotice(scope, 'persisted', 'stored')
  setEvent('foreign', 'ordinary')
  await request(0)
  learning.recordProactiveNotice(scope, 'foreign', 'stored')
  for (let i = 0; i < 64; i++) {
    setEvent('evict-' + i, 'ordinary')
    await request(0)
  }
  assert.equal(hasTrace('turn'), true)
  assert.equal(hasTrace('notice'), false)
  ctx.session.get = ({ sessionID }) => {
    if (['turn', 'notice', 'persisted'].includes(sessionID)) throw new Error('missing')
    if (sessionID === 'foreign') return { location: { directory: tmpdir() } }
    return { location: { directory: dir } }
  }
  for (const id of ['turn', 'notice', 'persisted', 'foreign']) await send('session.deleted', id)
  assert.equal(hasTrace('turn'), false)
  assert.equal(hasTrace('foreign'), true)
  assert.equal(learning.hasProactiveNotice(scope, 'persisted', 'stored'), false)
  assert.equal(learning.hasProactiveNotice(scope, 'foreign', 'stored'), true)
  handle.flushPendingRetrievalBuffers()
  const rows = store.listRecent(scope, { limit: 500 })
  for (const id of ['turn', 'notice', 'persisted']) {
    assert.equal(rows.some(row => row.sessionHash === sessionDigest(scope, id)), false)
  }
  assert.equal(otherWindow.prepare(
    "SELECT count(*) AS n FROM proactive_notices WHERE scope=? AND task_key IN ('turn','notice')",
  ).get(scope).n, 0)
  assert.equal(learning.hasProactiveNotice(scope, 'foreign', 'stored'), true)
})

for (const change of ['revoke', 'local-only', 'identity mismatch']) {
  test('a change during the selected source lookup prevents reuse: ' + change, async (t) => {
    const { host, privateStore, grants, learning, prompt, request, event, otherWindow, admissions } = await turnFixture(t)
    host.local = false
    learning.updateSettings(scope, { paused: true, localOnlyDisclosure: false })
    privateStore.remember('global', { kind: 'preference', body: 'pytest runner enabled' })
    const grant = grants.create({ scope: 'global', purpose: 'chat', destination: 'local/test',
      dataClasses: ['user-preference'], historical: false })
    await prompt('u1')
    await request()
    event.messages.push({ role: 'tool', content: [] })
    const lookup = privateStore.getByFact
    t.mock.method(privateStore, 'getByFact', (project, fact) => {
      const current = lookup(project, fact)
      if (change === 'identity mismatch') return { ...current, opaqueId: 'm_unexpected' }
      if (change === 'revoke') {
        otherWindow.exec('BEGIN IMMEDIATE')
        otherWindow.prepare('UPDATE disclosure_grants SET revoked_at=1 WHERE id=?').run(grant.id)
        otherWindow.prepare('UPDATE policy_revisions SET revision=revision+1 WHERE scope=?').run(project)
        otherWindow.exec('COMMIT')
      } else {
        otherWindow.prepare('UPDATE learning_settings SET local_only_disclosure=1 WHERE scope=?').run(scope)
      }
      return current
    })
    await request(change === 'identity mismatch' ? 1 : 0)
    assert.equal(admissions.at(-1), 'hard_invalidation')
  })
}

test('local-only policy enabled during final source validation blocks initial remote context', async (t) => {
  const { privateStore, grants, host, learning, prompt, request, event, traceBuffer } = await turnFixture(t, { withAdmission: true })
  host.local = false
  privateStore.remember('global', { kind: 'preference', body: 'pytest runner enabled' })
  grants.create({ scope: 'global', purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false })
  const lookup = privateStore.getByFact
  let armed = true
  t.mock.method(privateStore, 'getByFact', (project, fact) => {
    const current = lookup(project, fact)
    if (armed) {
      armed = false
      learning.updateSettings(scope, { localOnlyDisclosure: true })
    }
    return current
  })
  await prompt('u1')
  await request(0)
  assert.equal(armed, false)
  assert.equal(event.system.length, 0)
  assert.equal(traceBuffer.snapshotPending(scope).at(-1).abstainReason, 'gate_blocked')
})

test('purging a prior-session checkpoint during final reference validation blocks initial context', async (t) => {
  const { continuity, privateStore, prompt, request, event, dir, db } = await turnFixture(t)
  const fact = privateStore.remember(scope, { kind: 'fact', body: 'unrelated retained fact' })
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons checkpoint', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [fact.fact],
  })
  await prompt('u1', 'pytest icons')
  const lookup = privateStore.getByFact
  let armed = true
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (armed && owner === scope && key === fact.fact) {
      armed = false
      purge.purgeSessionArtifacts(db, scope, 'earlier')
    }
    return current
  })
  await request(0)
  assert.equal(armed, false)
  assert.equal(event.system.length, 0)
})

test('purging a prior-session checkpoint during reuse validation forces fresh retrieval without trace', async (t) => {
  const { continuity, prompt, request, event, admissions, dir, db } = await turnFixture(t)
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons checkpoint', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [],
  })
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.match(first, /pytest icons checkpoint/)
  event.messages.push({ role: 'tool', content: [] })
  const lookup = continuity.getCheckpoint
  let armed = true
  t.mock.method(continuity, 'getCheckpoint', (owner, worktree, id) => {
    const current = lookup(owner, worktree, id)
    if (armed) {
      armed = false
      purge.purgeSessionArtifacts(db, scope, 'earlier')
    }
    return current
  })
  await request(0)
  assert.equal(armed, false)
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.equal(event.system.length, 0)
})

test('preference grant expiry during initial retrieval removes memory and checkpoint references', async (t) => {
  const { continuity, privateStore, grants, host, prompt, request, event, learning, dir, traceBuffer } = await turnFixture(t, { withAdmission: true })
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  const fact = privateStore.remember(scope, { kind: 'fact', body: 'unrelated retained fact' }, now)
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons checkpoint', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [pref.fact, fact.fact],
  })
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  const listProcedures = learning.listProcedures
  t.mock.method(learning, 'listProcedures', (...args) => {
    const result = listProcedures(...args)
    now += 200
    return result
  })
  await prompt('u1', 'pytest icons')
  const block = await request()
  assert.match(block, /pytest icons checkpoint/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(block.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
  const row = traceBuffer.snapshotPending(scope).at(-1)
  assert.equal(row.items.some(item => item.decision === 'injected' && item.opaqueId === pref.opaqueId), false)
})

test('preference grant expiry during reuse validation removes cached memory and checkpoint references', async (t) => {
  const { continuity, privateStore, grants, host, prompt, request, event, admissions, dir } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  const fact = privateStore.remember(scope, { kind: 'fact', body: 'unrelated retained fact' }, now)
  continuity.upsertCheckpoint({
    scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons checkpoint', currentState: 'Pending',
    completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [pref.fact, fact.fact],
  })
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.match(first, /pytest icons preference token/)
  event.messages.push({ role: 'tool', content: [] })
  const lookup = privateStore.getByFact
  let armed = true
  let advanced = 0
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (armed && owner === scope && key === fact.fact) {
      armed = false
      advanced++
      now += 200
    }
    return current
  })
  const second = await request()
  assert.equal(advanced, 1)
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.match(second, /pytest icons checkpoint/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(second.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

for (const change of ['purge', 'forget', 'edit']) {
  test('a preference change during reuse validation forces fresh retrieval: ' + change, async (t) => {
    const { continuity, privateStore, prompt, request, event, admissions, dir, db } = await turnFixture(t)
    const now = 1000000
    t.mock.method(Date, 'now', () => now)
    // Test invalidation independently of WAL flush latency. Admission tests cover skipped_slow.
    t.mock.method(performance, 'now', () => now)
    const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
    const otherFact = privateStore.remember(scope, { kind: 'fact', body: 'unrelated retained fact' }, now)
    continuity.upsertCheckpoint({
      scope, worktree: dir, sessionId: 'earlier', status: 'open', goal: 'pytest icons checkpoint', currentState: 'Pending',
      completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [otherFact.fact],
    })
    await prompt('u1', 'pytest icons')
    const first = await request()
    assert.match(first, /pytest icons preference token/)
    assert.ok(first.includes(otherFact.fact))
    event.messages.push({ role: 'tool', content: [] })
    const lookup = privateStore.getByFact
    let armed = true
    let changes = 0
    t.mock.method(privateStore, 'getByFact', (owner, key) => {
      const current = lookup(owner, key)
      if (armed && owner === scope && key === otherFact.fact) {
        armed = false
        changes++
        if (change === 'purge') purge.purgeByContentScan({ db, privateStore }, scope, 'preference token', now)
        else if (change === 'forget') privateStore.runImmediate(() => privateStore.forget(scope, pref.fact))
        else privateStore.edit(scope, pref.fact, 'pytest icons preference TOKEN', now)
      }
      return current
    })
    const second = await request()
    assert.equal(changes, 1)
    assert.equal(admissions.at(-1), 'hard_invalidation')
    assert.match(second, /pytest icons checkpoint/)
    assert.equal(second.includes('pytest icons preference token'), false)
    if (change === 'edit') assert.match(second, /pytest icons preference TOKEN/)
    else assert.equal(second.includes(pref.fact), false)
  })
}

test('preference expiry during final scope revision read drops it from initial context', async (t) => {
  const { privateStore, grants, host, prompt, request, event } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest icons retained fact' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  const lookup = privateStore.getByFact
  let expireNext = false
  let advanced = 0
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) expireNext = true
    return current
  })
  const scopeRevision = privateStore.scopeRevision
  t.mock.method(privateStore, 'scopeRevision', (...args) => {
    const revision = scopeRevision(...args)
    if (expireNext) {
      expireNext = false
      advanced++
      now += 200
    }
    return revision
  })
  await prompt('u1', 'pytest icons')
  const block = await request()
  assert.equal(advanced, 1)
  assert.match(block, /pytest icons retained fact/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(block.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

test('preference expiry during final reuse revision read forces fresh retrieval', async (t) => {
  const { privateStore, grants, host, prompt, request, event, admissions } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest icons retained fact' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.match(first, /pytest icons preference token/)
  event.messages.push({ role: 'tool', content: [] })
  const lookup = privateStore.getByFact
  let armed = true
  let expireNext = false
  let advanced = 0
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (armed && owner === scope && key === pref.fact) {
      armed = false
      expireNext = true
    }
    return current
  })
  const scopeRevision = privateStore.scopeRevision
  t.mock.method(privateStore, 'scopeRevision', (...args) => {
    const revision = scopeRevision(...args)
    if (expireNext) {
      expireNext = false
      advanced++
      now += 200
    }
    return revision
  })
  const second = await request()
  assert.equal(advanced, 1)
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.match(second, /pytest icons retained fact/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(second.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

for (const change of ['purge', 'forget', 'edit']) {
  test('a preference change during initial final permission read blocks remote context: ' + change, async (t) => {
    const { privateStore, grants, host, prompt, request, event, db } = await turnFixture(t)
    let now = 1000000
    t.mock.method(Date, 'now', () => now)
    const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
    host.local = false
    grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false }, now)
    const lookup = privateStore.getByFact
    let armed = false
    t.mock.method(privateStore, 'getByFact', (owner, key) => {
      const current = lookup(owner, key)
      if (owner === scope && key === pref.fact) armed = true
      return current
    })
    const canDisclose = grants.canDisclose
    let changes = 0
    t.mock.method(grants, 'canDisclose', (query) => {
      if (armed) {
        armed = false
        changes++
        if (change === 'purge') purge.purgeByContentScan({ db, privateStore }, scope, 'preference token', now)
        else if (change === 'forget') privateStore.forget(scope, pref.fact)
        else privateStore.edit(scope, pref.fact, 'pytest icons preference TOKEN', now)
      }
      return canDisclose(query)
    })
    await prompt('u1', 'pytest icons')
    await request(0)
    assert.equal(changes, 1)
  })
}

for (const change of ['purge', 'forget', 'edit']) {
  test('a preference change during reused final permission read forces fresh retrieval: ' + change, async (t) => {
    const { privateStore, grants, host, prompt, request, event, admissions, db } = await turnFixture(t)
    let now = 1000000
    t.mock.method(Date, 'now', () => now)
    const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
    host.local = false
    grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false }, now)
    await prompt('u1', 'pytest icons')
    const first = await request()
    assert.match(first, /pytest icons preference token/)
    event.messages.push({ role: 'tool', content: [] })
    const canDisclose = grants.canDisclose
    let armed = true
    let changes = 0
    t.mock.method(grants, 'canDisclose', (query) => {
      if (armed) {
        armed = false
        changes++
        if (change === 'purge') purge.purgeByContentScan({ db, privateStore }, scope, 'preference token', now)
        else if (change === 'forget') privateStore.forget(scope, pref.fact)
        else privateStore.edit(scope, pref.fact, 'pytest icons preference TOKEN', now)
      }
      return canDisclose(query)
    })
    const second = await request(change === 'edit' ? 1 : 0)
    assert.equal(changes, 1)
    assert.equal(admissions.at(-1), 'hard_invalidation')
    assert.equal((second ?? '').includes('pytest icons preference token'), false)
    assert.equal(second?.includes(pref.fact) ?? false, false)
    if (change === 'edit') assert.match(second, /pytest icons preference TOKEN/)
  })
}

test('a preference change from another connection during final permission read blocks remote context', async (t) => {
  const { privateStore, grants, host, prompt, request, otherWindow } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false }, now)
  const lookup = privateStore.getByFact
  let armed = false
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) armed = true
    return current
  })
  const canDisclose = grants.canDisclose
  let changes = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed) {
      armed = false
      changes++
      otherWindow.prepare('UPDATE memories SET body=? WHERE fact=?').run('pytest icons preference changed', pref.fact)
    }
    return canDisclose(query)
  })
  await prompt('u1', 'pytest icons')
  await request(0)
  assert.equal(changes, 1)
})

test('preference expiry during initial project-fact permission read drops only the preference', async (t) => {
  const { privateStore, grants, host, prompt, request, event } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest icons retained fact' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  const lookup = privateStore.getByFact
  let armed = false
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) armed = true
    return current
  })
  const canDisclose = grants.canDisclose
  let advanced = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed && query.dataClass === 'project-fact') {
      armed = false
      advanced++
      now += 200
    }
    return canDisclose(query)
  })
  await prompt('u1', 'pytest icons')
  const block = await request()
  assert.equal(advanced, 1)
  assert.match(block, /pytest icons retained fact/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(block.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

test('preference expiry during reused project-fact permission read forces fresh retrieval without it', async (t) => {
  const { privateStore, grants, host, prompt, request, event, admissions } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest icons retained fact' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.match(first, /pytest icons preference token/)
  event.messages.push({ role: 'tool', content: [] })
  const canDisclose = grants.canDisclose
  let armed = true
  let advanced = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed && query.dataClass === 'project-fact') {
      armed = false
      advanced++
      now += 200
    }
    return canDisclose(query)
  })
  const second = await request()
  assert.equal(advanced, 1)
  assert.equal(admissions.at(-1), 'hard_invalidation')
  assert.match(second, /pytest icons retained fact/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(second.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

test('unrelated project write during initial final permission read retries once and keeps frozen context', async (t) => {
  const { privateStore, grants, host, prompt, request, event, admissions, count } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false }, now)
  const lookup = privateStore.getByFact
  let armed = false
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) armed = true
    return current
  })
  const canDisclose = grants.canDisclose
  let writes = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed && writes === 0) {
      armed = false
      writes++
      privateStore.remember(other, { kind: 'fact', body: 'pytest unrelated project write' }, now)
    }
    return canDisclose(query)
  })
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.equal(writes, 1)
  assert.match(first, /pytest icons preference token/)
  const searches = count()
  event.messages.push({ role: 'tool', content: [] })
  assert.equal(await request(), first)
  assert.equal(count(), searches)
  assert.deepEqual(admissions, ['first_turn', 'reused'])
})

test('unrelated project write during reused final permission read retries once and reuses frozen context', async (t) => {
  const { privateStore, grants, host, prompt, request, event, admissions, count } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false }, now)
  await prompt('u1', 'pytest icons')
  const first = await request()
  assert.match(first, /pytest icons preference token/)
  event.messages.push({ role: 'tool', content: [] })
  const lookup = privateStore.getByFact
  let armed = false
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) armed = true
    return current
  })
  const canDisclose = grants.canDisclose
  let writes = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed && writes === 0) {
      armed = false
      writes++
      privateStore.remember(other, { kind: 'fact', body: 'pytest unrelated project write' }, now)
    }
    return canDisclose(query)
  })
  const searches = count()
  const second = await request()
  assert.equal(writes, 1)
  assert.equal(second, first)
  assert.equal(count(), searches)
  assert.equal(admissions.at(-1), 'reused')
})

test('retry after unrelated write keeps expiry enforcement at the final permission step', async (t) => {
  const { privateStore, grants, host, prompt, request, event } = await turnFixture(t)
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'pytest icons preference token' }, now)
  privateStore.remember(scope, { kind: 'fact', body: 'pytest icons retained fact' }, now)
  host.local = false
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['project-fact'], historical: false }, now)
  grants.create({ scope, purpose: 'chat', destination: 'local/test', dataClasses: ['user-preference'], historical: false,
    expiresAt: now + 100 }, now)
  const lookup = privateStore.getByFact
  let armed = false
  t.mock.method(privateStore, 'getByFact', (owner, key) => {
    const current = lookup(owner, key)
    if (owner === scope && key === pref.fact) armed = true
    return current
  })
  const canDisclose = grants.canDisclose
  let writes = 0
  t.mock.method(grants, 'canDisclose', (query) => {
    if (armed && writes === 0) {
      armed = false
      writes++
      privateStore.remember(other, { kind: 'fact', body: 'pytest unrelated project write' }, now)
      now += 200
    }
    return canDisclose(query)
  })
  await prompt('u1', 'pytest icons')
  const block = await request()
  assert.equal(writes, 1)
  assert.match(block, /pytest icons retained fact/)
  for (const text of ['pytest icons preference token', pref.fact, pref.opaqueId]) {
    assert.equal(block.includes(text), false)
    assert.equal(event.system[0].text.includes(text), false)
  }
})

test('constructor command through execute.after does not throw diagnostics or enqueue a false job', async (t) => {
  const { dir, privateStore, learning, grants, continuity } = fixture(t)
  const hooks = {}
  const diagnostics = []
  const registered = { async dispose() {} }
  learning.recordEpisode({
    scope, worktree: dir, source: 'seed-failure', taskKey: 'sess-1', category: 'pkg-install',
    situation: 'pkg-install failed in project task', attempted: 'manager:npm', failureKind: 'nonzero-exit',
    outcome: 'failed', verified: true,
  }, 1000)
  const handle = await attachLifecycleHooks({
    ctx: {
      session: {
        async hook(name, fn) { hooks[name] = fn; return registered },
        async get() { return { location: { directory: dir } } },
      },
      tool: { async hook(name, fn) { hooks[name] = fn; return registered } },
      provider: { get: async () => ({ settings: { baseURL: 'http://localhost' } }) },
    },
    scope: { id: scope, directory: dir, canonicalRoot: dir },
    continuity, privateStore, learning, grants, memory: () => ({}),
    onDiagnostic: (_, code, error) => diagnostics.push([code, error]),
  })
  try {
    await hooks['execute.after']({
      sessionID: 'sess-1', id: 'call-1', messageID: 'msg-1', tool: 'bash',
      input: { command: 'constructor install' }, status: 'completed', result: { metadata: { exit: 0 } },
    })
    assert.deepEqual(diagnostics, [])
    assert.equal(learning.listJobs(scope).length, 0)
  } finally {
    await handle.dispose()
  }
})
