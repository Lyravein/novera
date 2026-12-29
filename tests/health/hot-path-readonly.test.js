import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { attachSkillAdapter } from '../../dist/adapters/opencode/skills.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import * as proactive from '../../dist/retrieval/proactive.js'
import { fingerprintContent } from '../../dist/skills/validator.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import * as metrics from '../../dist/storage/metrics-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'

const scope = '11111111-1111-4111-8111-111111111111'
const nowMs = 1_750_000_000_000
const input = {
  projectScope: scope, sessionId: 'sess-1', queryText: 'run pytest', destination: 'local/model',
  isApprovedLocal: true, surfacePolicy: { proactive: true }, nowMs,
}
const sample = {
  scope, latencyMs: 1, injected: true, skippedSlow: false, estimatedTokens: 10,
  itemCount: 1, hasHandoff: false, hasSuggestion: false, hasGraphify: false,
}
const listProcedures = (_scope, opts) => opts.statuses.includes('active') ? [{
  id: 'p1', scope, key: 'recovery:test-run:runner:pytest', category: 'test-run',
  title: 'Run pytest', guidance: 'Use pytest -q', triggerTerms: ['pytest', 'test'],
  applicability: 'project', status: 'active', confidence: 0.9, verifiedTasks: 3,
  reuseSuccesses: 2, reuseFailures: 0, lastVerifiedAt: 1000, createdAt: 1000, updatedAt: 1000,
}] : []

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'novera-readonly-'))
  const raw = new DatabaseSync(':memory:')
  t.after(() => {
    raw.close()
    rmSync(directory, { recursive: true, force: true })
  })
  for (const sql of MIGRATIONS) raw.exec(sql)
  let attempts = 0
  function count(sql) {
    if (!/^\s*SELECT\b/i.test(sql)) attempts++
  }
  function prepare(sql) {
    const stmt = raw.prepare(sql)
    const execute = (method) => (...params) => {
      count(sql)
      return stmt[method](...params)
    }
    return { get: execute('get'), all: execute('all'), run: execute('run'), finalize() {} }
  }
  const shim = {
    prepare, query: prepare,
    run: (sql, params = []) => prepare(sql).run(...params),
    exec(sql) { count(sql); raw.exec(sql) },
    transaction: (fn) => ({
      immediate() {
        shim.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          shim.exec('COMMIT')
          return result
        } catch (err) {
          shim.exec('ROLLBACK')
          throw err
        }
      },
    }),
  }
  const db = wrapBunDatabase(shim)
  const deps = {
    privateStore: createPrivateStore(shim), grants: createGrantStore(shim),
    learning: { ...createLearningStore(shim), listProcedures },
    skills: createSkillStore(shim), metrics: metrics.createMetricsStore(db),
  }
  async function readOnly(fn) {
    const changes = () => raw.prepare('SELECT total_changes() AS n').get().n
    const before = changes()
    const probe = shim.prepare('DELETE FROM retrieval_metrics')
    raw.exec('PRAGMA query_only=ON')
    try {
      attempts = 0
      assert.throws(() => probe.run(), /readonly/i)
      assert.equal(attempts, 1)
      attempts = 0
      try {
        await fn()
      } finally {
        assert.equal(changes(), before)
        assert.equal(attempts, 0)
      }
    } finally {
      raw.exec('PRAGMA query_only=OFF')
    }
  }
  return { raw, db, deps, directory, readOnly }
}

test('retrieveForChat buffers samples and deduplicates notices before and after commit', () => {
  const flushedMetrics = []
  const flushedNotices = []
  const metricsBuffer = metrics.createMetricsBuffer({
    recordSamplesBatch(samples) { flushedMetrics.push(...samples); return samples.length },
    pruneMetrics() { return 0 },
  })
  const retriever = createContextRetriever({
    privateStore: { scopeRevision: () => '1:1:1:0', searchTerms: () => [], list: () => ({ items: [], total: 0 }) },
    grants: { policyRevision: () => 1, canDisclose: () => true },
    learning: {
      learningRevision: () => '0:1:100:1:0:0', getSettings: () => ({ paused: false, localOnlyDisclosure: false }),
      listProcedures, hasProactiveNotice: () => flushedNotices.length > 0,
      recordProactiveNotice: (...args) => flushedNotices.push(args),
    },
    metricsBuffer,
  })
  assert.match(retriever.retrieveForChat(input), /Use pytest -q/)
  assert.equal(metricsBuffer.pendingCount(), 1)
  assert.equal(retriever.retrieveForChat({ ...input, nowMs: nowMs + 1000 }), undefined)
  assert.equal(flushedMetrics.length + flushedNotices.length, 0)
  retriever.flushBuffers((fn) => fn())
  metricsBuffer.flush()
  assert.equal(flushedMetrics.length, 2)
  assert.deepEqual(flushedNotices, [[scope, input.sessionId, 'proc:p1:3', nowMs]])
  assert.equal(retriever.retrieveForChat(input), undefined)
})

test('registered context stays read-only for empty, blocked, slow, error and successful calls with companions', async (t) => {
  const { directory, deps, readOnly } = fixture(t)
  const manual = { id: 'pytest', name: 'pytest', content: 'testing' }
  deps.skills.upsertCompanion({ scope, targetSkillId: manual.id, targetFingerprint: fingerprintContent(manual.content),
    guidance: 'Check the fixture', triggerTerms: ['pytest'] })
  let refreshCalls = 0
  let storeWrites = 0
  let local = true
  let list = async () => [manual]
  let sendUpdate
  const updated = new Promise((resolve) => { sendUpdate = resolve })
  const hooks = {}
  const reg = { async dispose() {} }
  const ctx = {
    event: { async *subscribe({ types, signal }) {
      if (types.includes('skill.updated')) {
        await updated
        yield { type: 'skill.updated' }
      }
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    } },
    skill: { transform: () => reg, list: () => { refreshCalls++; return list() }, reload: async () => {} },
    provider: { get: () => ({ settings: { baseURL: local ? 'http://localhost' : 'https://example.com' } }) },
    session: { get: () => ({ location: { directory } }), hook(name, fn) { hooks[name] = fn; return reg } },
    tool: { hook: () => reg },
  }
  const project = { id: scope, directory }
  const adapter = await attachSkillAdapter({ ctx, scope: project, skills: deps.skills, skillsRootDir: () => directory })
  t.after(() => adapter.dispose())
  for (const [store, name] of [[deps.metrics, 'recordRetrievalSample'], [deps.learning, 'recordProactiveNotice'],
    [deps.metrics, 'recordSamplesBatch'], [deps.metrics, 'pruneMetrics']]) {
    const orig = store[name]
    store[name] = (...args) => { storeWrites++; return orig(...args) }
  }
  const diagnostics = []
  const lifecycle = await attachLifecycleHooks({
    ...deps, ctx, scope: project, memory: () => ({}), refreshManualSkills: adapter.refreshManualSkills,
    companionsReady: adapter.companionsReady, onDiagnostic: (_component, code) => diagnostics.push(code),
  })
  t.after(() => lifecycle.dispose())
  const ask = async (text, sessionID = input.sessionId) => {
    const event = { sessionID, system: [], model: { providerID: 'local', id: 'model' },
      messages: [{ role: 'user', content: [{ type: 'text', text }] }] }
    await hooks.context(event)
    return event.system[0]?.text
  }
  refreshCalls = 0
  await readOnly(async () => {
    assert.equal(await ask(''), undefined)
    assert.equal(await ask('unrelated'), undefined)
    local = false
    assert.equal(await ask('pytest'), undefined)
    local = true
    const clock = t.mock.method(performance, 'now', (() => { let ms = 0; return () => ms += 300 })())
    assert.equal(await ask('pytest'), undefined)
    clock.mock.restore()
    assert.match(await ask('pytest'), /Use pytest -q/)
    assert.match(await ask('pytest'), /Check the fixture/)
    const fail = t.mock.method(deps.privateStore, 'searchTermsWithScores', () => { throw Error('read failed') })
    assert.equal(await ask('pytest'), undefined)
    fail.mock.restore()
    assert.deepEqual(diagnostics, ['context_hook_failed'])
    assert.equal(refreshCalls, 0)
    assert.equal(storeWrites, 0)
  })
  let rejectList
  list = () => new Promise((_resolve, reject) => { rejectList = reject })
  sendUpdate()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(refreshCalls, 1)
  assert.equal(await ask('pytest'), undefined)
  rejectList(Error('unavailable'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await ask('pytest'), undefined)
  list = async () => [manual]
  await adapter.syncAndReload()
  assert.match(await ask('pytest'), /Check the fixture/)
  assert.equal(refreshCalls, 2)
  let resolveOld
  list = () => new Promise((resolve) => { resolveOld = resolve })
  const old = adapter.refreshManualSkills()
  list = async () => { throw Error('unavailable') }
  await adapter.refreshManualSkills()
  resolveOld([manual])
  await old
  assert.equal(await ask('pytest'), undefined)
})

test('a failed reload invalidates skill lists started before and during the reload', async (t) => {
  const { directory, deps } = fixture(t)
  const skill = { transform: () => ({ async dispose() {} }), list: async () => [] }
  const adapter = await attachSkillAdapter({
    ctx: { skill }, scope: { id: scope, directory }, skills: deps.skills, skillsRootDir: () => directory,
  })
  t.after(() => adapter.dispose())
  assert.equal(adapter.companionsReady(), true)
  for (const timing of ['before', 'during']) {
    let finishList, failReload
    skill.list = () => new Promise((resolve) => { finishList = resolve })
    skill.reload = () => new Promise((_resolve, reject) => { failReload = reject })
    let pendingList
    if (timing === 'before') pendingList = adapter.refreshManualSkills()
    const reload = adapter.syncAndReload()
    if (timing === 'during') pendingList = adapter.refreshManualSkills()
    failReload(Error('reload failed'))
    await reload
    finishList([{ id: 'stale', name: 'stale', content: 'stale' }])
    await pendingList
    assert.equal(adapter.companionsReady(), false, timing)
    assert.deepEqual(adapter.getInstalledManualSkills(), [])
    skill.list = async () => []
    await adapter.refreshManualSkills()
    assert.equal(adapter.companionsReady(), true)
  }
})

test('a failed commit retains both snapshots and retry persists exactly once', (t) => {
  const { raw, db, deps } = fixture(t)
  const metricsBuffer = metrics.createMetricsBuffer(deps.metrics)
  const retriever = createContextRetriever({ ...deps, metricsBuffer })
  assert.match(retriever.retrieveForChat(input), /Use pytest -q/)
  const count = (table) => raw.prepare('SELECT count(*) AS n FROM ' + table).get().n
  raw.exec('PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED)')
  assert.throws(() => retriever.flushBuffers((fn) => db.runImmediate(() => {
    fn()
    assert.equal(count('retrieval_metrics'), 1)
    assert.equal(count('proactive_notices'), 1)
    raw.exec('INSERT INTO child VALUES (1)')
  })), /FOREIGN KEY/)
  assert.equal(count('retrieval_metrics') + count('proactive_notices'), 0)
  assert.equal(metricsBuffer.pendingCount(), 1)
  assert.equal(retriever.retrieveForChat(input), undefined)
  retriever.flushBuffers((fn) => db.runImmediate(() => {
    const result = fn()
    metricsBuffer.push(sample, nowMs + 1)
    return result
  }))
  assert.equal(metricsBuffer.pendingCount(), 1)
  assert.equal(count('retrieval_metrics'), 2)
  retriever.flushBuffers(db.runImmediate)
  retriever.flushBuffers(db.runImmediate)
  assert.equal(count('retrieval_metrics'), 3)
  assert.equal(count('proactive_notices'), 1)
  assert.equal(metricsBuffer.pendingCount(), 0)
})

test('metrics keep the newest 500, and maintenance enforces 30 days and 2000 rows per scope', (t) => {
  const { deps, raw } = fixture(t)
  const buffer = metrics.createMetricsBuffer(deps.metrics)
  for (let i = 0; i <= 500; i++) buffer.push({ ...sample, latencyMs: i }, nowMs)
  assert.equal(buffer.pendingCount(), 500)
  assert.equal(buffer.flush(), 500)
  assert.equal(raw.prepare('SELECT min(latency_ms) AS n FROM retrieval_metrics').get().n, 1)
  const old = nowMs - 30 * 86400000 - 1
  deps.metrics.recordRetrievalSample(sample, old)
  deps.metrics.recordRetrievalSample({ ...sample, scope: 'global' }, old)
  assert.equal(deps.metrics.pruneMetrics(scope, nowMs), 1)
  deps.metrics.recordSamplesBatch(Array.from({ length: 1501 }, () => ({ ...sample, nowMs })))
  assert.equal(deps.metrics.pruneMetrics(scope, nowMs), 1)
  assert.equal(deps.metrics.summarizeRetrieval(scope, nowMs).sampleCount, 2000)
  assert.equal(deps.metrics.pruneMetrics('global', nowMs), 1)
})

test('pending notice capacity is bounded, counts drops and discards purged sessions', (t) => {
  const { deps, db } = fixture(t)
  const notices = proactive.createProactiveNoticeBuffer(deps.learning)
  for (let i = 0; i <= 500; i++) notices.markSeen(scope, 'task-' + i, 'key')
  assert.equal(notices.overflowCount(), 1)
  notices.discardSession(scope, 'task-500')
  assert.equal(notices.flush(db.runImmediate), 499)
  assert.equal(deps.learning.hasProactiveNotice(scope, 'task-500', 'key'), false)
})
