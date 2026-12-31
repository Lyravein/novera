import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ControlRequest } from '../../dist/control/protocol.js'
import { createServerApprovals } from '../../dist/privacy/server-approvals.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createClaimsStore } from '../../dist/storage/claims-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { buildDeterministicSessionCard } from '../../dist/continuity/session-cards.js'
import { claimsDb, SCOPE } from './helpers/claims-db.mjs'
import { runClaimCommand } from '../../dist/ui/claims.js'

const viewer = { channelId: 'owner', viewerId: 'local' }
const project = { scopeKind: 'project' }
const typedKey = 'claim:runner'
const assertion = { ...project, type: 'claim.assert', typedKey, value: 'pytest' }
const resolve = { ...project, type: 'claim.resolve', typedKey, resolution: 'keep_user' }
const unpin = { ...project, type: 'claim.unpin', typedKey }
function setup(t) {
  const { db, shim } = claimsDb(t)
  const continuity = createContinuityStore(shim)
  const claims = createClaimsStore(db)
  const privateStore = createPrivateStore(shim)
  const changes = []
  const service = createServerApprovals({ privateStore, db, grants: createGrantStore(shim), claims, continuity },
    { worktree: '/here', onScopeMutated: scope => changes.push(scope) })
  service.registerChannel(viewer.channelId)
  function preview(action) {
    const result = service.preview(viewer, SCOPE, action)
    assert.ok(result.ok, result.code)
    return result.data
  }
  function commit(action) {
    const plan = preview(action)
    assert.ok(service.commit(viewer, SCOPE, plan).ok)
    assert.equal(service.commit(viewer, SCOPE, plan).ok, false)
  }
  return { service, continuity, claims, shim, changes, preview, commit, privateStore }
}

test('owner IPC uses strict project reads and preview-only claim writes', () => {
  const accepts = (op, payload) => ControlRequest.safeParse({ id: 'id', token: '0'.repeat(64), op, payload }).success
  for (const op of ['read.claims', 'read.session_cards']) {
    assert.ok(accepts(op, project))
    assert.ok(!accepts(op, { scopeKind: 'global' }))
    assert.ok(!accepts(op, { ...project, limit: 101 }))
  }
  for (const action of [assertion, resolve, unpin]) {
    assert.ok(accepts('preview', action))
    assert.ok(!accepts(action.type, action))
    assert.ok(!accepts('preview', { ...action, typedKey: 'fact:runner' }))
    assert.ok(!accepts('preview', { ...action, scopeKind: 'global', allowGlobal: true }))
  }
  assert.ok(!accepts('preview', { ...resolve, resolution: 'overwrite' }))
})

test('owner-only conflict preview, drift, pin, unpin and observed resolution', t => {
  const { service, changes, shim, claims, preview, commit, privateStore } = setup(t)
  const list = () => service.readClaims(viewer, SCOPE, project).data.claims
  assert.equal(service.readClaims({}, SCOPE, project).ok, false)
  assert.equal(service.preview(viewer, SCOPE, { ...assertion, value: 'invalid' }).ok, false)
  assert.equal(service.preview(viewer, SCOPE, resolve).ok, false)
  const plan = preview(assertion)
  assert.equal(list().length, 0)
  assert.ok(service.cancel(viewer, plan.planId))
  commit(assertion)
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
    facts: { runner: 'vitest' }, source: randomUUID(), task: randomUUID() })()
  assert.deepEqual(list().map(c => c.status), ['conflicted', 'conflicted'])
  const stale = preview(resolve)
  assert.match(stale.summary, /pytest/)
  assert.match(stale.summary, /vitest/)
  privateStore.remember(SCOPE, { kind: 'note', body: 'Changed after preview' })
  assert.equal(service.commit(viewer, SCOPE, stale).code, 'stale')
  commit(resolve)
  assert.ok(list().some(c => c.userOverride))
  commit(unpin)
  commit({ ...resolve, resolution: 'accept_observed' })
  assert.equal(claims.listClaims(SCOPE, { statuses: ['active'] }).find(c => c.typedKey)?.body, 'runner: vitest')
  assert.deepEqual(changes, [SCOPE, SCOPE, SCOPE, SCOPE])
  service.revokeChannel(viewer.channelId)
  assert.equal(service.readClaims(viewer, SCOPE, project).ok, false)
})

test('conflicts and pins stay actionable ahead of recent notes before the owner page limit', t => {
  const { privateStore, commit, service, shim } = setup(t)
  commit(assertion)
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
    facts: { runner: 'vitest' }, source: randomUUID(), task: randomUUID() })()
  for (let i = 0; i < 101; i++) privateStore.remember(SCOPE, { kind: 'note', body: 'Recent note ' + i }, Date.now() + i)
  const read = () => service.readClaims(viewer, SCOPE, { ...project, limit: 100 }).data.claims
  assert.equal(read().filter(c => c.status === 'conflicted').length, 2)
  commit(resolve)
  assert.ok(read().some(c => c.userOverride))
})

test('owner browse excludes handoffs, foreign and expired cards before LIMIT', t => {
  const { service, continuity } = setup(t)
  const nowMs = Date.now()
  for (const [sessionId, worktree] of [['valid', '/here'], ['expired', '/here'], ['foreign', '/other'], ['manual', '/here']]) {
    const card = buildDeterministicSessionCard({ status: 'completed', toolSignals: ['test-run:runner:pytest'],
      failedSignals: [], memoryRefs: [], decisionSummaries: [], nowMs: sessionId === 'expired' ? 1 : nowMs })
    continuity.upsertCheckpoint({ ...card, sessionId, worktree, scope: SCOPE,
      cardKind: sessionId === 'manual' ? 'checkpoint' : 'session_card' })
  }
  assert.equal(service.readSessionCards({}, SCOPE, project).ok, false)
  for (const query of [undefined, 'pytest', 'absent']) {
    const result = service.readSessionCards(viewer, SCOPE, { ...project, query, limit: 1 })
    assert.deepEqual(result.data.cards.map(c => c.sessionId), query === 'absent' ? [] : ['valid'])
  }
  assert.deepEqual(service.readCheckpoints(viewer, SCOPE, { includeCompleted: true }).data.checkpoints.map(c => c.sessionId), ['manual'])
})

test('assert, conflict resolution, unpin and card search use private dialogs and reject late replies', async () => {
  const sent = [], alerts = [], choices = [], prompts = []
  let current = true
  const client = { async request(op, input) {
    if (op === 'read.session_cards') {
      assert.equal(input.query, 'pytest')
      return { ok: true, data: { cards: [{ goal: 'Testing', completedWork: ['pytest'], decisions: [], blockers: [], expiresAt: Date.now() + 10000 }] } }
    }
    assert.equal(op, 'read.claims')
    return { ok: true, data: { claims: [{ typedKey, fact: 'assert:claim:runner', body: 'runner: pytest',
      epistemicClass: 'user_asserted', status: sent.length === 1 ? 'conflicted' : 'active', userOverride: sent.length > 1 }] } }
  } }
  const ctx = { ui: { dialog: { prompt: async () => prompts.shift(), alert: async options => alerts.push(options.message),
    select: async ({ options }) => options[choices.shift()].value }, toast: { show: () => {} } } }
  const run = (command, inline) => runClaimCommand({ ctx, client, command, inline,
    signal: new AbortController().signal, current: () => current, preview: async payload => sent.push(payload) })
  await run('assert', 'runner=pytest')
  choices.push(0, 0, 0)
  await run('claims')
  await run('claims')
  assert.deepEqual(sent, [assertion, resolve, unpin])
  prompts.push('pytest')
  choices.push(0)
  await run('cards')
  assert.match(alerts[0], /pytest/)
  client.request = async () => { current = false; return { ok: true, data: { claims: [] } } }
  await run('claims')
  assert.equal(alerts.length, 1)
})
