import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { buildAutomatedCheckpointDraft, extractCompactionDraft, sanitizeCheckpointInput } from '../../dist/continuity/checkpoint.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { createReflectionWorker } from '../../dist/learning/reflection.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import * as purge from '../../dist/storage/purge.js'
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
  const dir = mkdtempSync(join(tmpdir(), 'novera-session-'))
  const file = join(dir, 'test.db')
  const raw = new DatabaseSync(file)
  t.after(() => {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  })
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
  return { db, dir, file, seed, continuity, learning, privateStore, checkpoint }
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
