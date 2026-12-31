import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { buildDeterministicSessionCard } from '../../dist/continuity/session-cards.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { checkpointSource, sourcesContentCurrent } from '../../dist/retrieval/reference-sources.js'
import { createSessionPurge, purgeByFactId, purgeSessionArtifacts } from '../../dist/storage/purge.js'
import { createAdmissionTraceStore } from '../../dist/storage/admission-store.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { claimsDb, SCOPE } from './helpers/claims-db.mjs'

const NOW = 1_800_000_000_000
const TTL = 14 * 24 * 60 * 60 * 1000
const WORKTREE = '/tmp/novera-session-card-test'
function save(store, sessionId = 'old-session', changes = {}, now = NOW) {
  return store.upsertCheckpoint({ scope: SCOPE, worktree: WORKTREE, sessionId,
    ...buildDeterministicSessionCard({ status: 'completed', toolSignals: ['test-run:runner:pytest', 'typecheck:tool:tsc'],
      failedSignals: ['build:builder:vite'], memoryRefs: [], decisionSummaries: [], nowMs: now }), ...changes }, now)
}

test('cards store only closed signals and explicit decision summaries, with a maximum 14-day lifetime', () => {
  const card = buildDeterministicSessionCard({ status: 'completed', branch: 'feat/claims',
    toolSignals: ['test-run:runner:pytest', 'typecheck:tool:tsc', 'raw private conversation', 'test-run:runner:privateprompt'],
    failedSignals: ['build:builder:vite', 'another raw conversation'], memoryRefs: ['runner', 'mem:arch'],
    decisionSummaries: ['Keep memory_claims as a side table'], modelId: 'local/model', nowMs: NOW, ttlMs: TTL * 2 })
  assert.equal(card.cardKind, 'session_card')
  assert.ok(card.topicTerms.includes('pytest') && card.topicTerms.includes('tsc'))
  assert.ok(card.decisions.includes('Keep memory_claims as a side table'))
  assert.ok(card.blockers.some(line => line.includes('build:builder:vite')))
  assert.equal(JSON.stringify(card).includes('raw private'), false)
  assert.equal(JSON.stringify(card).includes('privateprompt'), false)
  assert.equal(card.expiresAt, NOW + TTL)
})

test('cards preserve existing handoffs, while an explicit handoff may replace a card', t => {
  const { shim } = claimsDb(t)
  const store = createContinuityStore(shim)
  const manual = save(store, 'manual', { cardKind: 'checkpoint', expiresAt: null, topicTerms: [], status: 'open', goal: 'Explicit owner handoff' })
  assert.deepEqual(save(store, 'manual'), manual)
  const card = save(store, 'automatic')
  const replaced = save(store, 'automatic', { cardKind: 'checkpoint', status: 'open', expiresAt: null })
  assert.equal(replaced.id, card.id)
  assert.equal(replaced.cardKind, 'checkpoint')
})

test('FTS card search isolates scope, worktree and current session, and excludes expired cards before LIMIT', t => {
  const { shim } = claimsDb(t)
  const store = createContinuityStore(shim)
  const card = save(store)
  save(store, 'expired', { expiresAt: NOW })
  save(store, 'current')
  save(store, 'foreign-tree', { worktree: '/another/tree' })
  save(store, 'foreign-scope', { scope: '22222222-2222-4222-8222-222222222222' })
  const found = store.searchSessionCards(SCOPE, WORKTREE, ['pytest'], { excludeSessionId: 'current', limit: 1, nowMs: NOW })
  assert.deepEqual(found.map(row => row.card.id), [card.id])
  assert.equal(typeof found[0].bm25Score, 'number')
  assert.equal(store.searchSessionCards(SCOPE, WORKTREE, ['" OR *'], { limit: 5, nowMs: NOW }).length, 0)
  assert.equal(store.searchSessionCards(SCOPE, WORKTREE, ['pytest'], { limit: 5, nowMs: NOW + TTL }).length, 0)
})

test('completed cross-session cards use context gates, references, expiry and a shared budget without memory churn', t => {
  const { shim, raw } = claimsDb(t)
  const continuity = createContinuityStore(shim)
  const privateStore = createPrivateStore(shim)
  const revision = privateStore.scopeRevision(SCOPE)
  const cp = save(continuity)
  assert.equal(privateStore.scopeRevision(SCOPE), revision)
  const grants = { policyRevision: () => 0, canDisclose: ({ isApprovedLocal }) => isApprovedLocal }
  const retriever = createContextRetriever({ privateStore, continuity, grants })
  const input = { projectScope: SCOPE, worktree: WORKTREE, sessionId: 'new-session', queryText: 'pytest',
    destination: 'local/model', isApprovedLocal: true, nowMs: NOW }
  const before = raw.prepare('SELECT total_changes() AS n').get().n
  assert.match(retriever.retrieveForChat(input), /pytest/)
  assert.equal(raw.prepare('SELECT total_changes() AS n').get().n, before)
  assert.equal(retriever.retrieveForChat({ ...input, isApprovedLocal: false }), undefined)
  assert.equal(retriever.retrieveForChat({ ...input, nowMs: NOW + TTL }), undefined)
  const sources = [checkpointSource(cp)]
  assert.equal(sourcesContentCurrent({ privateStore, continuity, grants }, { ...input, nowMs: NOW + TTL }, sources), false)
  const handoff = save(continuity, 'manual', { cardKind: 'checkpoint', status: 'open', goal: 'Owner pytest handoff', expiresAt: null })
  continuity.setResumedCheckpoint(SCOPE, WORKTREE, handoff.id, NOW)
  assert.match(retriever.retrieveForChat(input), /Owner pytest handoff/)
})

for (const path of ['owner-forget', 'purge', 'edit']) test('linked decision deletion clears cards, FTS and cached sources via ' + path, t => {
  const { shim, db, raw } = claimsDb(t)
  const continuity = createContinuityStore(shim)
  const owner = createPrivateStore(shim)
  const decision = owner.remember(SCOPE, { kind: 'decision', body: 'Use cedar architecture' })
  const card = save(continuity, 'decision-session', { memoryRefs: [decision.fact], decisions: [decision.body], topicTerms: ['cedar'] })
  const source = checkpointSource(card)
  if (path === 'owner-forget') owner.forget(SCOPE, decision.fact)
  else if (path === 'purge') purgeByFactId({ db, privateStore: owner }, SCOPE, decision.fact, NOW)
  else owner.edit(SCOPE, decision.fact, 'Use maple architecture')
  assert.equal(continuity.getCheckpoint(SCOPE, WORKTREE, card.id), undefined)
  assert.equal(raw.prepare("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'cedar'").get().n, 0)
  assert.equal(sourcesContentCurrent({ privateStore: owner, continuity, grants: { canDisclose: () => true } },
    { worktree: WORKTREE, nowMs: NOW }, [source]), false)
})

test('session deletion, revert and retention clear FTS rows and invalidate sources', t => {
  const { shim, db, raw } = claimsDb(t)
  const store = createContinuityStore(shim)
  save(store, 'deleted')
  assert.equal(store.deleteBySession(SCOPE, 'deleted'), 1)
  save(store, 'reverted')
  assert.equal(store.revertSession(SCOPE, 'reverted', 'message-1'), 1)
  save(store, 'purged')
  purgeSessionArtifacts(db, SCOPE, 'purged')
  save(store, 'expired', { expiresAt: NOW })
  createLearningStore(shim).runRetention(SCOPE, WORKTREE, NOW + 1)
  assert.equal(raw.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 0)
  assert.equal(raw.prepare('SELECT count(*) AS n FROM checkpoints_fts').get().n, 0)
})

async function lifecycleFixture(t) {
  const { tmpdir } = await import('node:os')
  const { attachLifecycleHooks } = await import('../../dist/adapters/opencode/lifecycle.js')
  const { scopedMemory } = await import('../../dist/storage/memory.js')
  const data = claimsDb(t)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'novera-cards-hook-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const continuity = createContinuityStore(data.shim)
  const privateStore = createPrivateStore(data.shim)
  const traceBuffer = createAdmissionTraceBuffer(createAdmissionTraceStore(data.db))
  const hooks = {}
  const host = { directory: dir, parentID: undefined, onGet: undefined }
  const reg = { async dispose() {} }
  let next = Promise.withResolvers()
  const errors = []
  const handle = await attachLifecycleHooks({
    ctx: {
      session: { hook: async (name, fn) => { hooks[name] = fn; return reg }, get: async ({ sessionID }) => {
        if (host.onGet) await host.onGet(sessionID)
        return { location: { directory: host.directory }, parentID: host.parentID }
      } },
      tool: { hook: async (name, fn) => { hooks[name] = fn; return reg } },
      provider: { get: async () => ({ settings: { baseURL: 'http://localhost' } }) },
      event: { async *subscribe({ signal }) {
        signal.addEventListener('abort', () => next.resolve(null), { once: true })
        while (!signal.aborted) {
          const event = await next.promise
          next = Promise.withResolvers()
          if (!event) break
          yield event
        }
      } },
    }, scope: { id: SCOPE, directory: dir }, memory: scopedMemory(data.shim), privateStore, continuity,
    traceBuffer, sessionPurge: createSessionPurge(data.db),
    grants: { policyRevision: () => 0, canDisclose: () => true }, onDiagnostic: (_, code) => errors.push(code),
  })
  t.after(async () => { await handle.dispose(); assert.deepEqual(errors, []) })
  const send = async (type, sessionID, more = {}) => {
    next.resolve({ type, data: { sessionID, ...more } })
    await new Promise(resolve => setImmediate(resolve))
  }
  return { ...data, dir, privateStore, continuity, host, hooks, send, handle }
}

test('idle capture uses only normalized tool outcomes and saved decisions, and preserves owner handoffs', async t => {
  const data = await lifecycleFixture(t)
  const decision = data.privateStore.remember(SCOPE, { kind: 'decision', body: 'Use cedar architecture' })
  const sessionID = 'idle-session'
  await data.hooks.context({ sessionID, system: [], model: { providerID: 'local', id: 'model' },
    messages: [{ id: 'raw', role: 'user', content: [{ type: 'text', text: 'private raw conversation about a sensitive roadmap' }] }] })
  await data.hooks['execute.after']({ sessionID, id: 'tool-1', messageID: 'raw', tool: 'bash',
    input: { command: 'python -m pytest' }, status: 'completed', result: { metadata: { exit: 0 } } })
  await data.hooks['experimental.idle']({ sessionID, background: [] })
  const card = data.continuity.getCheckpointBySession(SCOPE, data.dir, sessionID)
  assert.equal(card.cardKind, 'session_card')
  assert.ok(card.topicTerms.includes('pytest'))
  assert.deepEqual(card.decisions, [decision.body])
  assert.equal(JSON.stringify(card).includes('sensitive roadmap'), false)
  assert.equal(card.expiresAt - card.createdAt <= TTL, true)
  const handoff = data.continuity.upsertCheckpoint({ ...card, cardKind: 'checkpoint', status: 'open', goal: 'Owner handoff', expiresAt: null })
  await data.hooks['experimental.idle']({ sessionID, background: [] })
  assert.deepEqual(data.continuity.getCheckpointBySession(SCOPE, data.dir, sessionID), handoff)
})

test('idle capture skips child sessions, pending background work and foreign worktrees', async t => {
  const data = await lifecycleFixture(t)
  data.host.parentID = 'parent'
  await data.hooks['experimental.idle']({ sessionID: 'child', background: [] })
  data.host.parentID = undefined
  await data.hooks['experimental.idle']({ sessionID: 'background', background: [{ kind: 'shell' }] })
  data.host.directory = mkdtempSync(join(data.dir, 'foreign-'))
  await data.hooks['experimental.idle']({ sessionID: 'foreign', background: [] })
  assert.equal(data.raw.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 0)
})

for (const type of ['session.deleted', 'session.revert.committed']) test('idle capture cannot resurrect a card during ' + type, async t => {
  const data = await lifecycleFixture(t)
  let gets = 0
  const blocked = Promise.withResolvers()
  const release = Promise.withResolvers()
  data.host.onGet = async () => { if (++gets === 2) { blocked.resolve(); await release.promise } }
  const pending = data.hooks['experimental.idle']({ sessionID: 'racing', background: [] })
  await blocked.promise
  await data.send(type, 'racing', { to: 'message-1' })
  release.resolve()
  await pending
  assert.equal(data.raw.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 0)
  assert.equal(data.raw.prepare('SELECT count(*) AS n FROM checkpoints_fts').get().n, 0)
})

for (const type of ['session.deleted', 'session.revert.committed']) for (const pendingRead of [1, 2]) {
  test(`idle read ${pendingRead} cannot restore a card after ${type} when the host has forgotten the session`, async t => {
    const data = await lifecycleFixture(t)
    data.privateStore.remember(SCOPE, { kind: 'decision', body: 'Use cedar architecture' })
    let gets = 0
    const blocked = Promise.withResolvers()
    const release = Promise.withResolvers()
    data.host.onGet = async () => {
      if (++gets === pendingRead) { blocked.resolve(); await release.promise }
      else if (gets > pendingRead) throw new Error('Session no longer exists')
    }
    const pending = data.hooks['experimental.idle']({ sessionID: 'untracked-race', background: [] })
    await blocked.promise
    await data.send(type, 'untracked-race', { to: 'message-1' })
    release.resolve()
    await pending
    assert.equal(data.raw.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 0)
    assert.equal(data.raw.prepare('SELECT count(*) AS n FROM checkpoints_fts').get().n, 0)
    assert.deepEqual(data.continuity.searchSessionCards(SCOPE, data.dir, ['cedar'], { excludeSessionId: 'other-session', limit: 5 }), [])
  })
}

test('a retained historical decision body is never rendered after an owner edit', t => {
  const { shim } = claimsDb(t)
  const privateStore = createPrivateStore(shim)
  const continuity = createContinuityStore(shim)
  const decision = privateStore.remember(SCOPE, { kind: 'decision', body: 'Use cedar architecture' })
  save(continuity, 'history', { memoryRefs: [decision.fact], decisions: [decision.body], topicTerms: ['pytest'] })
  privateStore.edit(SCOPE, decision.fact, 'Use maple architecture', NOW, { redactPrevious: false })
  const retriever = createContextRetriever({ privateStore, continuity, grants: { policyRevision: () => 0, canDisclose: () => true } })
  const block = retriever.retrieveForChat({ projectScope: SCOPE, worktree: WORKTREE, sessionId: 'new', queryText: 'pytest',
    destination: 'local/model', isApprovedLocal: true, nowMs: NOW })
  assert.ok(!block.includes('cedar'))
})
