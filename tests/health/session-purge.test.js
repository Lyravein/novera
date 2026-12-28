import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  return { db, dir, file, seed, continuity, learning, privateStore, checkpoint, grants: createGrantStore(shim), skills: createSkillStore(shim) }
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

async function turnFixture(t) {
  const data = fixture(t)
  const { dir, file, privateStore } = data
  const otherWindow = new DatabaseSync(file)
  t.after(() => otherWindow.close())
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
  const handle = await attachLifecycleHooks({
    ...data, ctx, scope: { id: scope, directory: dir }, memory: () => ({}),
    sessionPurge: purge.createSessionPurge(data.db), onDiagnostic: (_, code) => errors.push(code),
    onAdmission: ({ trigger }) => admissions.push(trigger),
  })
  t.after(async () => { await handle.dispose(); assert.deepEqual(errors, []) })
  async function send(type) {
    next.resolve({ type, data: { sessionID, model } })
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
  return { ...data, host, event, ctx, send, prompt, request, handle, otherWindow, admissions, count: () => searches.mock.callCount() }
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
