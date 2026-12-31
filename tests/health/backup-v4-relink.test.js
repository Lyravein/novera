import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportScopeToZip, stageRestoreArchive } from '../../dist/backup/archive.js'
import { writeZip } from '../../dist/backup/zip.js'
import { buildDeterministicSessionCard } from '../../dist/continuity/session-cards.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { createClaimsStore } from '../../dist/storage/claims-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { listRelinkCandidates, relinkProjectScope } from '../../dist/storage/project-relink.js'
import { claimsDb, SCOPE } from './helpers/claims-db.mjs'
import { recordBodyTombstones } from '../../dist/storage/purge-hygiene.js'
import { createServerApprovals } from '../../dist/privacy/server-approvals.js'
import { createGrantStore } from '../../dist/storage/grants.js'

const target = '22222222-2222-4222-8222-222222222222'
function setup(t) {
  const { shim, db } = claimsDb(t)
  const dir = mkdtempSync(join(tmpdir(), 'novera-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const backup = createBackupStore(shim, { backupsDir: () => dir, preRestoreSnapshot: () => 'snapshot' })
  const continuity = createContinuityStore(shim)
  function save(sessionId, memoryRefs = [], decisionSummaries = [], nowMs = Date.now()) {
    return continuity.upsertCheckpoint({ scope: SCOPE, sessionId, worktree: dir,
      ...buildDeterministicSessionCard({ status: 'completed', toolSignals: ['test-run:runner:pytest'],
        failedSignals: [], memoryRefs, decisionSummaries, nowMs }) }, nowMs)
  }
  return { shim, db, dir, backup, continuity, save, claims: createClaimsStore(db), owner: createPrivateStore(shim) }
}

function fixture(dir, schemaVersion, records) {
  const counts = { memories: records.length, evidence: 0, projects: 0 }
  const files = {
    'manifest.json': JSON.stringify({ archiveVersion: 1, schemaVersion, createdAt: 1, scopeKind: 'project', counts }),
    'projects/projects.json': '[]', 'learning/evidence.jsonl': '',
    'memory/memories.jsonl': records.map(r => JSON.stringify(r)).join('\n'),
  }
  files['checksums.json'] = JSON.stringify(Object.fromEntries(Object.entries(files).map(([k, v]) =>
    [k, createHash('sha256').update(v).digest('hex')])))
  writeFileSync(join(dir, 'fixture.zip'), writeZip(Object.entries(files).map(([name, data]) =>
    ({ name, data: Buffer.from(data) }))), { mode: 0o600 })
}

for (const version of [1, 2, 3]) test('legacy ZIP v' + version + ' marks observations suspect and keeps decisions active', t => {
  const { backup, dir, claims } = setup(t)
  const base = { revision: 1, createdAt: 1, updatedAt: 0, sources: [] }
  fixture(dir, version, [
    { ...base, fact: 'runner', body: 'runner: vitest', origin: 'verified-project', kind: 'fact' },
    { ...base, fact: 'mem:owner', body: 'Use compact diffs', origin: 'explicit-user', kind: 'decision' },
  ])
  const staged = stageRestoreArchive(backup, SCOPE, 'fixture.zip', 'merge')
  assert.ok(staged.ok)
  assert.equal(backup.applyRestore({ scope: SCOPE, mode: 'merge', records: staged.staged.records }).imported, 2)
  assert.deepEqual(claims.listClaims(SCOPE).map(c => [c.fact, c.epistemicClass, c.status, c.typedKey]), [
    ['mem:owner', 'user_asserted', 'active', null], ['runner', 'imported', 'suspect', 'claim:runner'],
  ])
})

test('manifest re-verification of a legacy V3 import cannot bypass a manual runner choice', t => {
  const { backup, dir, claims, owner } = setup(t)
  owner.remember(SCOPE, { kind: 'decision', body: 'runner: pytest' })
  fixture(dir, 3, [{ fact: 'runner', body: 'runner: vitest', revision: 1, origin: 'verified-project',
    kind: 'fact', createdAt: 1, updatedAt: 1, sources: [] }])
  const staged = stageRestoreArchive(backup, SCOPE, 'fixture.zip', 'merge')
  assert.ok(staged.ok)
  backup.applyRestore({ scope: SCOPE, mode: 'merge', records: staged.staged.records })
  claims.verifyScopeFingerprints(SCOPE, { fingerprint: 'a'.repeat(64), inferredFacts: { runner: 'vitest' } })
  assert.deepEqual(owner.searchTerms(SCOPE, ['runner'], { limit: 5 }).map(c => c.body), ['runner: pytest'])
})

test('an untyped legacy assertion ID survives V3 restore, V4 export and restore', t => {
  const { backup, dir, owner } = setup(t)
  fixture(dir, 3, [{ fact: 'assert:legacy', body: 'Use relative paths', revision: 1, origin: 'explicit-user',
    kind: 'decision', createdAt: 1, updatedAt: 1, sources: [] }])
  const legacy = stageRestoreArchive(backup, SCOPE, 'fixture.zip', 'merge')
  backup.applyRestore({ scope: SCOPE, mode: 'merge', records: legacy.staged.records })
  const zip = exportScopeToZip(backup, SCOPE, 'project')
  const restored = stageRestoreArchive(backup, target, zip.archiveName, 'merge')
  assert.ok(restored.ok)
  backup.applyRestore({ scope: target, mode: 'merge', records: restored.staged.records })
  assert.equal(owner.getByFact(target, 'assert:legacy').typedKey, null)
})

test('same-body automatic observation cannot erase a manual decision on merge', t => {
  const { backup, owner, shim } = setup(t)
  const observe = (scope, runner, revision) => scopedMemory(shim)(scope).prepare({ origin: 'verified-project',
    owner: scope, revision, facts: { runner }, source: randomUUID(), task: randomUUID() })()
  observe(SCOPE, 'vitest', 1)
  const manual = owner.remember(SCOPE, { kind: 'decision', body: 'runner: vitest' })
  const zip = exportScopeToZip(backup, SCOPE, 'project')
  const restored = stageRestoreArchive(backup, target, zip.archiveName, 'merge')
  assert.equal(restored.staged.summaryCounts.toImport, 2)
  backup.applyRestore({ scope: target, mode: 'merge', records: restored.staged.records })
  observe(target, 'jest', 2)
  assert.equal(owner.getByFact(target, manual.fact).body, 'runner: vitest')
  assert.equal(owner.searchTerms(target, ['jest'], { limit: 10 }).length, 0)
})

for (const mode of ['move', 'decision', 'fact', 'merge']) test('an owner can resolve a partial conflict after ' + mode, t => {
  const { db, shim, dir, claims, owner, backup } = setup(t)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
    facts: { runner: 'vitest' }, source: randomUUID(), task: randomUUID() })()
  if (mode === 'move') {
    db.run('INSERT INTO projects VALUES(?,?,?,?,1)', [SCOPE, 'old', dir, join(dir, 'missing')])
    recordBodyTombstones(db, target, null, ['runner: vitest'], 10)
    relinkProjectScope(shim, { fromScopeId: SCOPE, toScopeId: target, toWorktree: dir })
  } else {
    if (mode === 'merge') {
      scopedMemory(shim)(target).prepare({ origin: 'verified-project', owner: target, revision: 1,
        facts: { runner: 'jest' }, source: randomUUID(), task: randomUUID() })()
      claims.verifyScopeFingerprints(target, { fingerprint: 'b'.repeat(64), inferredFacts: { runner: 'pytest' } })
      assert.equal(owner.getByFact(target, 'runner').status, 'retired')
    }
    const zip = exportScopeToZip(backup, SCOPE, 'project')
    const restoreMode = mode === 'merge' ? 'merge' : 'selective'
    const kinds = mode === 'merge' ? undefined : [mode]
    const restored = stageRestoreArchive(backup, target, zip.archiveName, restoreMode, kinds)
    backup.applyRestore({ scope: target, mode: restoreMode, kinds, records: restored.staged.records })
  }
  assert.equal(claims.listClaims(target, { statuses: ['conflicted'] }).length, 1)
  if (mode === 'fact' || mode === 'decision') {
    const runner = mode === 'fact' ? 'vitest' : 'pytest'
    scopedMemory(shim)(target).prepare({ origin: 'verified-project', owner: target, revision: 2,
      facts: { runner, manager: 'bun' }, source: randomUUID(), task: randomUUID() })()
    assert.equal(owner.getByFact(target, 'manager').body, 'manager: bun')
    assert.equal(claims.listClaims(target, { statuses: ['conflicted'] }).length, 1)
  }
  assert.equal(owner.searchTerms(target, ['runner'], { limit: 10 }).length, 0)
  const service = createServerApprovals({ db, claims, privateStore: owner, grants: createGrantStore(shim) }, { worktree: dir })
  const viewer = { viewerId: 'owner', channelId: 'private' }
  service.registerChannel(viewer.channelId)
  const preview = resolution => service.preview(viewer, target, { type: 'claim.resolve', scopeKind: 'project',
    typedKey: 'claim:runner', resolution })
  assert.equal(preview(mode === 'fact' ? 'keep_user' : 'accept_observed').ok, false)
  const plan = preview(mode === 'fact' ? 'accept_observed' : 'keep_user')
  assert.ok(plan.ok)
  assert.ok(service.commit(viewer, target, plan.data).ok)
  if (mode === 'merge') assert.equal(owner.getByFact(target, 'runner').status, 'retired')
  assert.deepEqual(owner.searchTerms(target, ['runner'], { limit: 10 }).map(item => item.body),
    [mode === 'fact' ? 'runner: vitest' : 'runner: pytest'])
})

test('V4 ZIP round-trips a pinned conflict pair with evidence and full metadata', t => {
  const { backup, shim, claims, db } = setup(t)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
    facts: { runner: 'vitest' }, fingerprint: 'a'.repeat(64), source: randomUUID(), task: randomUUID() })()
  assert.ok(claims.resolveConflict(SCOPE, 'claim:runner', 'keep_user'))
  db.run('UPDATE memory_claims SET valid_until=2000000000000')
  const zip = exportScopeToZip(backup, SCOPE, 'project')
  assert.equal(zip.counts.evidence, 1)
  const staged = stageRestoreArchive(backup, target, zip.archiveName, 'merge')
  assert.ok(staged.ok)
  assert.equal(backup.applyRestore({ scope: target, mode: 'merge', records: staged.staged.records }).imported, 2)
  const rows = scope => backup.exportScope(scope).memories.sort((a, b) => a.fact.localeCompare(b.fact))
  assert.deepEqual(rows(target), rows(SCOPE))
})

test('merge preserves an agreeing owner assertion and all observation evidence', t => {
  const { shim, backup, claims } = setup(t)
  for (let i = 0; i < 65; i++) {
    scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
      facts: { runner: 'vitest' }, source: randomUUID(), task: randomUUID() })()
  }
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'vitest' })
  const zip = exportScopeToZip(backup, SCOPE, 'project')
  assert.equal(zip.counts.evidence, 65)
  const staged = stageRestoreArchive(backup, target, zip.archiveName, 'merge')
  assert.ok(staged.ok)
  assert.equal(staged.staged.summaryCounts.toImport, 2)
  assert.equal(backup.applyRestore({ scope: target, mode: 'merge', records: staged.staged.records }).imported, 2)
  assert.equal(backup.exportScope(target).memories.find(m => m.fact === 'runner').sources.length, 65)
  assert.equal(claims.listClaims(target).filter(c => c.epistemicClass === 'user_asserted').length, 1)
})

test('V4 rejects mismatched provenance and invalid typed claim metadata', t => {
  const { dir, claims, backup } = setup(t)
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'pytest' })
  const [record] = backup.exportScope(SCOPE).memories
  for (const patch of [{ origin: 'verified-project' }, { typedKey: 'fact:runner' }, { typedKey: 'claim:manager' }, { fingerprint: 'bad' }]) {
    fixture(dir, 4, [{ ...record, ...patch }])
    assert.deepEqual(stageRestoreArchive(backup, target, 'fixture.zip', 'merge'), { ok: false, code: 'invalid' })
  }
})

test('replace removes cards derived from replaced decisions and preserves unrelated cards', t => {
  const { backup, owner, save, continuity, dir } = setup(t)
  const item = owner.remember(SCOPE, { kind: 'decision', body: 'Use willowmarker for releases' })
  save('linked', [item.fact], [item.body])
  save('other')
  backup.applyRestore({ scope: SCOPE, mode: 'replace', records: [] })
  assert.equal(continuity.searchSessionCards(SCOPE, dir, ['willowmarker'], { limit: 5 }).length, 0)
  assert.ok(continuity.getCheckpointBySession(SCOPE, dir, 'other'))
})

test('move discovers completed cards, preserves live card FTS and claims, and removes orphan state', t => {
  const { shim, db, claims, continuity, save, dir } = setup(t)
  const missing = join(dir, 'missing')
  db.run('INSERT INTO projects VALUES(?,?,?,?,1)', [SCOPE, 'old', missing, missing])
  db.run('INSERT INTO projects VALUES(?,?,?,?,1)', [target, 'new', dir, dir])
  const card = save('live')
  save('expired', [], [], 1)
  assert.deepEqual(listRelinkCandidates(shim, target).map(r => r.id), [SCOPE])
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:manager', value: 'bun' })
  db.run('INSERT INTO policy_revisions VALUES(?,1)', [SCOPE])
  db.run("INSERT INTO disclosure_grants VALUES('g',?,'chat','model','[]',0,1,NULL,NULL)", [SCOPE])
  db.run("INSERT INTO import_cursors VALUES(?,'old','fresh',1,2,NULL,'idle',0,0,0,NULL,1)", [SCOPE])
  db.run("INSERT INTO import_seen_sessions VALUES(?,'seen','processed',1)", [SCOPE])
  db.run("INSERT INTO retrieval_metrics VALUES('m',?,'day',1,0,0,0,0,0,0,0,1)", [SCOPE])
  db.run("INSERT INTO admission_events VALUES('e',?,'s','t','first_turn','injected',NULL,1,1,1,1,1,1,'system',1)", [SCOPE])
  db.run("INSERT INTO admission_items VALUES('e',?,'id','memory','injected',1,1)", [SCOPE])
  const result = relinkProjectScope(shim, { fromScopeId: SCOPE, toScopeId: target, toWorktree: dir })
  assert.equal(result.mode, 'move')
  assert.equal(result.migratedCheckpoints, 1)
  assert.equal(claims.listClaims(target)[0].typedKey, 'claim:manager')
  const [match] = continuity.searchSessionCards(target, dir, ['pytest'], { limit: 5 })
  assert.deepEqual(match.card, { ...card, id: match.card.id, scope: target })
  for (const table of ['projects', 'memory_claims', 'checkpoints', 'admission_events', 'admission_items',
    'retrieval_metrics', 'disclosure_grants', 'policy_revisions', 'import_cursors', 'import_seen_sessions']) {
    const key = table === 'projects' ? 'id' : table === 'admission_items' ? 'source_scope' : 'scope'
    assert.equal(db.query('SELECT count(*) n FROM ' + table + ' WHERE ' + key + '=?').get(SCOPE).n, 0, table)
  }
  assert.equal(db.query('SELECT count(*) n FROM disclosure_grants').get().n, 0)
})

test('relink honors destination body tombstones and manual choices, including linked cards', t => {
  const { shim, db, owner, save, dir, continuity } = setup(t)
  db.run('INSERT INTO projects VALUES(?,?,?,?,1)', [SCOPE, 'old', dir, join(dir, 'missing')])
  const item = owner.remember(SCOPE, { kind: 'decision', body: 'Redwoodmarker deployment' })
  save('linked', [item.fact], [item.body])
  recordBodyTombstones(db, target, null, [item.body], 10)
  recordBodyTombstones(db, SCOPE, null, ['Previously forgotten'], 10)
  owner.remember(target, { kind: 'decision', body: 'runner: pytest' })
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, revision: 1,
    facts: { runner: 'vitest' }, source: randomUUID(), task: randomUUID() })()
  relinkProjectScope(shim, { fromScopeId: SCOPE, toScopeId: target, toWorktree: dir })
  assert.equal(owner.getByFact(target, item.fact), undefined)
  assert.equal(owner.getByFact(target, 'runner'), undefined)
  assert.equal(continuity.searchSessionCards(target, dir, ['redwoodmarker'], { limit: 5 }).length, 0)
  assert.equal(db.query('SELECT count(*) n FROM restore_exclusions WHERE scope=?').get(target).n, 2)
  assert.equal(db.query('SELECT count(*) n FROM restore_exclusions WHERE scope=?').get(SCOPE).n, 0)
})
