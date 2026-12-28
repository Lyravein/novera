import assert from 'node:assert/strict'
import test from 'node:test'
import { ABSTAIN_REASONS, createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { createIdleLearningScheduler } from '../../dist/learning/scheduler.js'
import { createAdmissionTraceStore, purgeSessionDecisions } from '../../dist/storage/admission-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'
import { admissionEvent } from './admission-fixture.js'

const scope = '11111111-1111-4111-8111-111111111111'
const input = { projectScope: scope, sessionId: 'synthetic-session', queryText: 'violet icons',
  destination: 'local/model', isApprovedLocal: true }
function fixture(t) {
  const worktree = mkdtempSync(join(tmpdir(), 'novera-admission-'))
  const raw = new DatabaseSync(join(worktree, 'db'))
  t.after(() => { raw.close(); rmSync(worktree, { recursive: true, force: true }) })
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  for (const sql of MIGRATIONS) raw.exec(sql)
  const shim = {
    prepare: sql => raw.prepare(sql), query: sql => raw.prepare(sql), run: (sql, params = []) => raw.prepare(sql).run(...params), exec: sql => raw.exec(sql),
    transaction: fn => ({ immediate() {
      raw.exec('BEGIN IMMEDIATE')
      try { const result = fn(); raw.exec('COMMIT'); return result }
      catch (err) { raw.exec('ROLLBACK'); throw err }
    } }),
  }
  const db = wrapBunDatabase(shim)
  const store = createAdmissionTraceStore(db)
  const traceBuffer = createAdmissionTraceBuffer(store)
  const deps = { traceBuffer, privateStore: createPrivateStore(shim), grants: createGrantStore(shim),
    learning: createLearningStore(shim), skills: createSkillStore(shim), continuity: createContinuityStore(shim) }
  return { raw, db, store, deps, worktree, traceBuffer, ask: createContextRetriever(deps).retrieveForChat }
}

test('buffer bounds, validates and merges decisions and acknowledges only committed snapshots', t => {
  const { traceBuffer, db, store } = fixture(t)
  const rows = Array.from({ length: 501 }, (_, i) => ({ ...admissionEvent(scope), createdAt: Date.now() + i }))
  rows.forEach(row => traceBuffer.push(row))
  assert.equal(traceBuffer.pendingCount(), 500)
  assert.equal(traceBuffer.snapshotPending(scope)[0].id, rows[1].id)
  assert.throws(() => traceBuffer.flush(fn => db.runImmediate(() => { fn(); throw Error('rollback') })), /rollback/)
  assert.equal(traceBuffer.pendingCount(), 500)
  assert.deepEqual(store.listRecent(scope), [])
  store.recordBatch([rows[500]])
  assert.deepEqual(traceBuffer.listRecent(scope, { limit: 2 }).map(row => [row.id, row.pending]),
    [[rows[500].id, false], [rows[499].id, true]])
  assert.equal(traceBuffer.flush(db.runImmediate), 499)
  assert.equal(traceBuffer.pendingCount(), 0)
})

test('one closed decision per attempt, with no raw context in traces', t => {
  const { ask, deps, traceBuffer, raw } = fixture(t)
  deps.privateStore.remember(scope, { kind: 'note', body: 'violet icons ' + 'x'.repeat(500) })
  raw.exec('PRAGMA query_only=ON')
  for (const opts of [{ holdout: true }, { userDisabled: true }, { queryText: 'unrelated' },
    { queryText: 'violet quiet lakes' }, { modelLimits: { context: 1024 } }, { isApprovedLocal: false }]) {
    assert.equal(ask({ ...input, ...opts }), undefined)
  }
  const clock = t.mock.method(performance, 'now', (() => { let ms = 0; return () => ms += 300 })())
  assert.equal(ask(input), undefined)
  clock.mock.restore()
  const drift = t.mock.method(deps.privateStore, 'scopeRevision', (() => { let i = 0; return () => String(i++) })())
  assert.equal(ask(input), undefined)
  drift.mock.restore()
  t.mock.method(deps.privateStore, 'searchTermsWithScores', () => { throw Error('synthetic-read-error') })
  assert.throws(() => ask(input))
  const rows = traceBuffer.snapshotPending(scope)
  assert.deepEqual(rows.map(row => row.abstainReason ?? row.outcome), ['holdout', 'user_disabled', 'no_candidates',
    'below_threshold', 'budget_too_small', 'gate_blocked', 'skipped_slow', 'gate_blocked', 'error'])
  assert.equal(rows[7].items[0].decision, 'filtered_revision')
  assert.equal(rows.every(row => row.selectedCount === 0 && row.items.every(i => i.decision !== 'injected')), true)
  assert.doesNotMatch(JSON.stringify(rows), /synthetic|violet|icons|quiet|lakes|local.model/)
})

function seedSurfaces({ deps, worktree }) {
  deps.privateStore.remember(scope, { kind: 'fact', body: 'Use violet icons' })
  deps.continuity.upsertCheckpoint({ scope, worktree, sessionId: 'earlier', status: 'open', goal: 'Finish violet icons',
    currentState: 'Pending', completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [] })
  deps.skills.upsertCompanion({ scope, targetSkillId: 'violet', targetFingerprint: 'fixture',
    guidance: 'Check contrast', triggerTerms: ['violet'] })
  for (let i = 0; i < 4; i++) deps.learning.upsertProcedureWithEvidence({ scope, key: 'icons', category: 'build',
    title: 'Icons', guidance: 'Align to grid', triggerTerms: ['icons'], applicability: 'project',
    source: 'source-' + i, taskKey: 'task-' + i, outcome: 'verified' })
  mkdirSync(join(worktree, 'graphify-out'))
  writeFileSync(join(worktree, 'graphify-out/graph.json'), JSON.stringify({ nodes: [{ id: 'violet' }, { id: 'violet' }] }))
}

test('evaluation defaults, individual opt-ins, ablations and live defaults identify only rendered sources', t => {
  const data = fixture(t)
  seedSurfaces(data)
  const { worktree, traceBuffer, ask, db, store } = data
  const expected = { memory: 'Use violet icons', checkpoint: 'Finish violet icons', proactive: 'Align to grid',
    companion: 'Check contrast', graphify: '[graphify/module]' }
  const surfaces = Object.keys(expected)
  let turn = 0
  function check(policy, enabled) {
    const block = ask({ ...input, worktree, surfacePolicy: policy, sessionId: 'session-' + ++turn })
    const row = traceBuffer.snapshotPending(scope).at(-1)
    assert.equal(row.selectedCount, enabled.length)
    assert.deepEqual(row.items.filter(i => i.decision === 'injected').map(i => i.surface).sort(), enabled.toSorted())
    for (const key of surfaces) assert.equal((block ?? '').split(expected[key]).length - 1, Number(enabled.includes(key)), key)
  }
  check({}, ['memory', 'checkpoint'])
  for (const surface of surfaces) {
    check({ memory: false, checkpoint: false, [surface]: true }, [surface])
    check(Object.fromEntries(surfaces.map(k => [k, k !== surface])), surfaces.filter(k => k !== surface))
  }
  check(undefined, surfaces)
  traceBuffer.flush(db.runImmediate)
  assert.equal(store.listRecent(scope, { limit: 50 }).length, turn)
})

async function lifecycleFixture(t) {
  const data = fixture(t)
  seedSurfaces(data)
  const { worktree, deps } = data
  const hooks = {}
  const reg = { async dispose() {} }
  const ctx = {
    session: { hook(name, fn) { hooks[name] = fn; return reg }, get: () => ({ location: { directory: worktree } }) },
    provider: { get: () => ({ settings: { baseURL: 'http://localhost' } }) }, tool: { hook: () => reg },
  }
  const diagnostics = []
  const handle = await attachLifecycleHooks({ ...deps, ctx, memory: () => ({}), scope: { id: scope, directory: worktree },
    onDiagnostic: (_, code, error) => diagnostics.push([code, error]) })
  const other = new DatabaseSync(join(worktree, 'db'))
  const db = wrapBunDatabase({ query: sql => other.prepare(sql), run: (sql, params = []) => other.prepare(sql).run(...params) })
  t.after(async () => { other.close(); await handle.dispose() })
  const event = { model: { providerID: 'local', id: 'model' }, sessionID: input.sessionId, system: [],
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: input.queryText }] }] }
  return { ...data, handle, ctx, other, diagnostics, request: () => hooks.context(event), event,
    purge: () => purgeSessionDecisions(db, scope, input.sessionId) }
}

test('lifecycle reuses the same turn id, rechecks auxiliary sources, and drops obsolete notices after session purge', async t => {
  const { request, event, traceBuffer, raw, handle, other, purge, store } = await lifecycleFixture(t)
  raw.exec('PRAGMA query_only=ON')
  await request()
  assert.match(event.system[0].text, /Align to grid/)
  event.messages.push({ role: 'tool', content: [] })
  await request()
  const pending = () => traceBuffer.snapshotPending(scope)
  assert.deepEqual(pending().map(row => row.triggerKind), ['first_turn', 'reused'])
  assert.equal(pending()[0].turnId, pending()[1].turnId)
  assert.equal(pending()[1].selectedCount, 5)
  other.prepare('DELETE FROM skill_companions WHERE scope=?').run(scope)
  assert.deepEqual(pending(), [])
  await request()
  assert.doesNotMatch(event.system[0].text, /Check contrast/)
  assert.equal(pending()[0].triggerKind, 'hard_invalidation')
  purge()
  assert.deepEqual(pending(), [])
  raw.exec('PRAGMA query_only=OFF')
  handle.flushPendingRetrievalBuffers()
  assert.equal(raw.prepare('SELECT count(*) AS n FROM proactive_notices').get().n, 0)
  assert.equal(store.listRecent(scope).length, 0)
  await request()
  assert.notEqual(pending()[0].triggerKind, 'reused')
  assert.match(event.system[0].text, /Align to grid/)
  event.messages.push({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'other' }] })
  await request()
  assert.notEqual(pending()[0].turnId, pending()[1].turnId)
  handle.flushPendingRetrievalBuffers()
  assert.equal(store.listRecent(scope).length, 2)
})

test('late host replies and unowned sessions do not create linked decisions', async t => {
  const { request, event, ctx, purge, traceBuffer } = await lifecycleFixture(t)
  const provider = ctx.provider.get
  ctx.provider.get = () => { purge(); return provider() }
  await request()
  assert.deepEqual(event.system, [])
  ctx.session.get = () => undefined
  await request()
  assert.equal(traceBuffer.pendingCount(), 0)
  assert.equal(traceBuffer.unknownCount(), 1)
})

test('slow and failed source checks on continuation remove the old block and log a single empty decision', async t => {
  const { request, event, traceBuffer, deps, diagnostics } = await lifecycleFixture(t)
  await request()
  event.messages.push({ role: 'tool', content: [] })
  const clock = t.mock.method(performance, 'now', (() => { let ms = 0; return () => ms += 300 })())
  await request()
  clock.mock.restore()
  assert.equal(event.system.length, 0)
  const fail = t.mock.method(deps.privateStore, 'getByFact', () => { throw Error('synthetic-read-error') })
  await request()
  fail.mock.restore()
  assert.deepEqual(diagnostics, [['context_hook_failed', undefined]])
  assert.equal(event.system.length, 0)
  const rows = traceBuffer.snapshotPending(scope)
  assert.deepEqual(rows.map(row => row.outcome), ['injected', 'skipped_slow', 'error'])
  assert.deepEqual(rows.map(row => row.selectedCount), [5, 0, 0])
})

test('disabled surfaces never read candidates, including memory-backed checkpoint references', t => {
  const data = fixture(t)
  seedSurfaces(data)
  const { deps, ask, worktree, traceBuffer } = data
  for (const [store, method] of [[deps.privateStore, 'searchTermsWithScores'], [deps.privateStore, 'list'],
    [deps.skills, 'listCompanions'], [deps.learning, 'listProcedures']]) {
    t.mock.method(store, method, () => { throw Error('disabled surface read') })
  }
  assert.match(ask({ ...input, worktree, surfacePolicy: { memory: false } }), /Finish violet icons/)
  t.mock.method(deps.continuity, 'getResumedCheckpoint', () => { throw Error('disabled surface read') })
  assert.equal(ask({ ...input, worktree, surfacePolicy: { memory: false, checkpoint: false } }), undefined)
  assert.equal(traceBuffer.snapshotPending(scope).at(-1).abstainReason, 'user_disabled')
})

test('existing context and cross-surface duplicates do not use the remaining budget', t => {
  const data = fixture(t)
  seedSurfaces(data)
  const { ask, worktree, traceBuffer, deps } = data
  deps.skills.upsertCompanion({ scope, targetSkillId: 'violet', targetFingerprint: 'fixture',
    guidance: 'Align to grid', triggerTerms: ['violet'] })
  const block = ask({ ...input, worktree, contextLines: ['Use violet icons', 'Finish violet icons', 'violet'] })
  assert.equal(block.split('Align to grid').length - 1, 1)
  const row = traceBuffer.snapshotPending(scope)[0]
  assert.equal(row.selectedCount, 1)
  assert.equal(row.items.filter(i => i.decision === 'filtered_duplicate').length, 4)
})

test('a remote request loses disclosure if local-only policy is enabled during ranking', t => {
  const { ask, deps, traceBuffer } = fixture(t)
  deps.privateStore.remember(scope, { kind: 'fact', body: 'Use violet icons' })
  deps.grants.create({ scope, purpose: 'chat', destination: input.destination, dataClasses: ['project-fact'], historical: false })
  const search = deps.privateStore.searchTermsWithScores
  t.mock.method(deps.privateStore, 'searchTermsWithScores', (...args) => {
    deps.learning.updateSettings(scope, { localOnlyDisclosure: true })
    return search(...args)
  })
  assert.equal(ask({ ...input, isApprovedLocal: false, surfacePolicy: {} }), undefined)
  assert.equal(traceBuffer.snapshotPending(scope)[0].abstainReason, 'gate_blocked')
})

test('automatic handoffs require relevance, suppress duplicates and respect the worktree', t => {
  const data = fixture(t)
  seedSurfaces(data)
  const { ask, worktree, traceBuffer, deps } = data
  assert.equal(ask({ ...input, worktree, queryText: 'unrelated' }), undefined)
  assert.equal(ask({ ...input, worktree: join(worktree, 'different'), surfacePolicy: { memory: false } }), undefined)
  deps.privateStore.remember(scope, { kind: 'note', body: 'Finish violet icons' })
  const block = ask({ ...input, worktree })
  assert.equal(block.split('Finish violet icons').length - 1, 1)
  const row = traceBuffer.snapshotPending(scope).at(-1)
  assert.equal(row.items.filter(i => i.decision === 'filtered_duplicate').length, 1)
})


test('policy and empty intent abstentions remain pending until idle flush and retention', async t => {
  const { deps, ask, traceBuffer, store, worktree, db } = fixture(t)
  deps.learning.updateSettings(scope, { localOnlyDisclosure: true })
  assert.equal(ask({ ...input, isApprovedLocal: false }), undefined)
  assert.equal(ask({ ...input, queryText: 'please the and' }), undefined)
  const pending = traceBuffer.snapshotPending(scope)
  assert.deepEqual(pending.map(row => row.abstainReason), ['disabled_by_policy', 'no_intent'])
  assert.ok(pending.every(row => ABSTAIN_REASONS.includes(row.abstainReason)))
  assert.equal(store.listRecent(scope).length, 0)
  const expired = { ...admissionEvent(scope), createdAt: 1 }
  store.recordBatch([expired])
  const scheduler = createIdleLearningScheduler({ scope, worktree, ...deps, isBusy: () => false,
    flushPendingRetrievalBuffers: () => traceBuffer.flush(db.runImmediate), pruneAdmissionTrace: store.pruneRetention })
  await scheduler.runNow()
  scheduler.dispose()
  assert.equal(traceBuffer.pendingCount(), 0)
  assert.equal(store.listRecent(scope).length, 2)
  assert.equal(store.listRecent(scope).some(row => row.id === expired.id), false)
})
