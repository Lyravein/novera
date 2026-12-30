import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createClaimsStore, normalizeTypedKey } from '../../dist/storage/claims-store.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { claimsDb, SCOPE } from './helpers/claims-db.mjs'

function observe(shim, value, revision = 1) {
  return scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE,
    source: randomUUID(), task: randomUUID(), revision, facts: { runner: value } })?.()
}

test('typed keys use a bounded noncolliding namespace', () => {
  assert.equal(normalizeTypedKey('claim', 'runner'), 'claim:runner')
  assert.equal(normalizeTypedKey('pref', 'diff style'), 'claim:pref:diff_style')
  for (const key of ['fact', '__proto__', 'constructor']) assert.throws(() => normalizeTypedKey(key, 'runner'))
})

for (const order of ['user-first', 'probe-first']) test('conflict preserves both claims and evidence (' + order + ')', t => {
  const { raw, shim, db } = claimsDb(t)
  const store = createClaimsStore(db)
  if (order === 'probe-first') observe(shim, 'vitest')
  store.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  if (order === 'user-first') observe(shim, 'vitest')
  assert.deepEqual(raw.prepare('SELECT status FROM memory_claims ORDER BY fact').all().map(r => r.status), ['conflicted', 'conflicted'])
  assert.equal(raw.prepare('SELECT count(*) AS n FROM memories WHERE active=1').get().n, 2)
  assert.equal(raw.prepare('SELECT count(*) AS n FROM evidence').get().n, 1)
  const privateStore = createPrivateStore(shim)
  assert.equal(privateStore.list(SCOPE, { limit: 10, offset: 0 }).total, 2)
  assert.equal(privateStore.search(SCOPE, 'runner', { limit: 10 }).length, 2)
  const retriever = createContextRetriever({ privateStore, claims: store,
    grants: { policyRevision: () => 0, canDisclose: () => true } })
  assert.equal(retriever.retrieveForChat({ projectScope: SCOPE, sessionId: 's', queryText: 'runner',
    destination: 'local/model', isApprovedLocal: true }), undefined)
  store.resolveConflict(SCOPE, 'claim:runner', 'keep_user')
  const user = privateStore.getByFact(SCOPE, 'assert:claim:runner')
  assert.equal(user.status, 'active')
  assert.equal(user.userOverride, true)
  observe(shim, 'vitest', 2)
  assert.equal(privateStore.getByFact(SCOPE, user.fact).status, 'active')
  assert.notEqual(privateStore.getByFact(SCOPE, 'runner').status, 'active')
  store.unpinUserOverride(SCOPE, 'claim:runner')
  assert.equal(privateStore.getByFact(SCOPE, user.fact).status, 'conflicted')
})

test('matching probes and stale revisions do not fabricate a conflict', t => {
  const { shim, db } = claimsDb(t)
  const store = createClaimsStore(db)
  store.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'pytest', 3)
  observe(shim, 'vitest', 1)
  const owner = createPrivateStore(shim)
  assert.equal(owner.getByFact(SCOPE, 'runner').body, 'runner: pytest')
  assert.equal(owner.getByFact(SCOPE, 'assert:claim:runner').status, 'active')
})

test('owner structured edits reconcile instead of deleting the other claim', t => {
  const { shim, db, raw } = claimsDb(t)
  const owner = createPrivateStore(shim)
  owner.rememberStructured(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'vitest')
  owner.edit(SCOPE, 'assert:claim:runner', 'runner: vitest')
  assert.equal(owner.getByFact(SCOPE, 'assert:claim:runner').status, 'active')
  assert.equal(raw.prepare('SELECT count(*) AS n FROM evidence').get().n, 1)
  assert.throws(() => createClaimsStore(db).assertStructuredClaim(SCOPE, { typedKey: 'fact:runner', value: 'pytest' }))
})

test('accept_observed and scope isolation leave the owner in control', t => {
  const { shim, db } = claimsDb(t)
  const claims = createClaimsStore(db)
  const owner = createPrivateStore(shim)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'vitest')
  assert.equal(claims.resolveConflict('22222222-2222-4222-8222-222222222222', 'claim:runner', 'keep_user'), false)
  assert.equal(claims.resolveConflict(SCOPE, 'claim:runner', 'accept_observed'), true)
  assert.equal(owner.getByFact(SCOPE, 'runner').status, 'active')
  assert.equal(owner.getByFact(SCOPE, 'assert:claim:runner').status, 'retired')
  assert.equal(claims.hasConflictedMatches(SCOPE, ['runner']), false)
})

test('conflict-only abstention records a bounded reason without writing on retrieval', async t => {
  const { db, shim, raw } = claimsDb(t)
  const { createAdmissionTraceBuffer } = await import('../../dist/retrieval/admission-trace.js')
  const { createAdmissionTraceStore } = await import('../../dist/storage/admission-store.js')
  const claims = createClaimsStore(db)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'vitest')
  const traceBuffer = createAdmissionTraceBuffer(createAdmissionTraceStore(db))
  const retriever = createContextRetriever({ privateStore: createPrivateStore(shim), claims, traceBuffer,
    grants: { policyRevision: () => 0, canDisclose: () => true } })
  const before = raw.prepare('SELECT total_changes() AS n').get().n
  assert.equal(retriever.retrieveForChat({ projectScope: SCOPE, sessionId: 's', queryText: 'runner',
    destination: 'local/model', isApprovedLocal: true }), undefined)
  assert.equal(traceBuffer.listRecent(SCOPE)[0].abstainReason, 'conflicted_only')
  assert.equal(raw.prepare('SELECT total_changes() AS n').get().n, before)
})

test('accept_observed survives later identical probes until an explicit owner assertion', t => {
  const { shim, db } = claimsDb(t)
  const claims = createClaimsStore(db)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'vitest')
  claims.resolveConflict(SCOPE, 'claim:runner', 'accept_observed')
  observe(shim, 'vitest', 2)
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'active')
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'assert:claim:runner').status, 'retired')
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'conflicted')
})

for (const path of ['restore', 'relink']) test('typed conflicts reconcile transactionally on ' + path, async t => {
  const { shim, db, raw } = claimsDb(t)
  const other = '22222222-2222-4222-8222-222222222222'
  const claims = createClaimsStore(db)
  claims.assertStructuredClaim(other, { typedKey: 'claim:runner', value: 'pytest' })
  observe(shim, 'vitest')
  if (path === 'restore') {
    const { createBackupStore } = await import('../../dist/storage/backup-store.js')
    const backup = createBackupStore(shim, { backupsDir: () => '/tmp', preRestoreSnapshot: () => 'test.db' })
    const records = backup.exportScope(other).memories
    backup.applyRestore({ scope: SCOPE, records, mode: 'merge' })
  } else {
    const { relinkProjectScope } = await import('../../dist/storage/project-relink.js')
    raw.prepare('INSERT INTO projects VALUES(?,?,?,?,?)').run(other, 'old', '/nonexistent-novera-claims-old', '/nonexistent-novera-claims-old', 1)
    relinkProjectScope(shim, { fromScopeId: other, toScopeId: SCOPE, toWorktree: '/tmp' })
  }
  assert.deepEqual(claims.listClaims(SCOPE).map(r => r.status), ['conflicted', 'conflicted'])
  assert.equal(createPrivateStore(shim).searchTerms(SCOPE, ['runner'], { limit: 10 }).length, 0)
})

test('official typed claim API returns records and supports cfg, preference and reconciliation', t => {
  const { db, shim } = claimsDb(t)
  const claims = createClaimsStore(db)
  assert.equal(normalizeTypedKey('cfg', 'diff style'), 'claim:cfg:diff_style')
  const assertion = claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest', kind: 'decision', body: 'runner: pytest' })
  assert.equal(assertion.fact, 'assert:claim:runner')
  assert.match(assertion.opaqueId, /^m_/)
  observe(shim, 'vitest')
  const reconciled = claims.reconcileObservationWithAssertions(SCOPE, { fact: 'runner', typedKey: 'claim:runner', body: 'runner: vitest' })
  assert.equal(reconciled.outcome, 'conflicted')
  assert.equal(claims.listClaims(SCOPE, { statuses: ['conflicted'] }).length, 2)
  assert.equal(claims.listClaims(SCOPE, { statuses: ['active'] }).length, 0)
})

for (const namespace of ['cfg', 'pref']) test('generic ' + namespace + ' conflicts compare full nonempty values', t => {
  const { raw, db, shim } = claimsDb(t)
  const key = normalizeTypedKey(namespace, 'diff style')
  const fact = key.slice(6)
  const claims = createClaimsStore(db)
  claims.assertStructuredClaim(SCOPE, { typedKey: key, value: 'concise changes' })
  raw.prepare('INSERT INTO memories(scope,fact,revision,body,active) VALUES(?,?,1,?,1)').run(SCOPE, fact, fact + ': verbose changes')
  raw.prepare("INSERT INTO memory_claims(scope,fact,status,epistemic_class,typed_key,recorded_at) VALUES(?,?,'active','verified_observation',?,1)").run(SCOPE, fact, key)
  const result = claims.reconcileObservationWithAssertions(SCOPE, { fact, typedKey: key, body: fact + ': verbose changes' })
  assert.equal(result.outcome, 'conflicted')
  assert.equal(createPrivateStore(shim).searchTerms(SCOPE, ['changes'], { limit: 10 }).length, 0)
})

test('nonactive observations cannot report an active reconciliation outcome', t => {
  const { raw, db, shim } = claimsDb(t)
  const claims = createClaimsStore(db)
  observe(shim, 'vitest')
  for (const status of ['suspect', 'candidate', 'quarantined', 'invalidated', 'archived']) {
    raw.prepare('UPDATE memory_claims SET status=?').run(status)
    assert.throws(() => claims.reconcileObservationWithAssertions(SCOPE, { fact: 'runner', typedKey: 'claim:runner', body: 'runner: vitest' }))
    assert.equal(claims.listClaims(SCOPE)[0].status, status)
  }
})

test('legacy manual decisions with an assert prefix remain protected without a structured key', t => {
  const { raw, shim } = claimsDb(t)
  const owner = createPrivateStore(shim)
  const item = owner.remember(SCOPE, { kind: 'decision', body: 'runner: pytest' })
  raw.prepare('UPDATE memories SET fact=? WHERE fact=?').run('assert:legacy', item.fact)
  raw.prepare('UPDATE memory_meta SET fact=? WHERE fact=?').run('assert:legacy', item.fact)
  raw.prepare('UPDATE memory_claims SET fact=? WHERE fact=?').run('assert:legacy', item.fact)
  assert.equal(observe(shim, 'vitest'), false)
  assert.equal(owner.getByFact(SCOPE, 'runner'), undefined)
})
