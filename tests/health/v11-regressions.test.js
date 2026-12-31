import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { exportScopeToZip, stageRestoreArchive } from '../../dist/backup/archive.js'
import { readZip, writeZip } from '../../dist/backup/zip.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const SCOPE = '11111111-1111-4111-8111-111111111111'
const GLOBAL = 'global'
const TASK = '33333333-3333-4333-8333-333333333333'

function openDb(t) {
  const root = mkdtempSync(join(tmpdir(), 'novera-v11-regress-'))
  const raw = new DatabaseSync(join(root, 'test.db'))
  raw.exec('PRAGMA foreign_keys=ON')
  t.after(() => {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  })
  const wrapStmt = (stmt) => ({
    get: (...args) => stmt.get(...args),
    all: (...args) => stmt.all(...args),
    finalize: () => {},
  })
  const shim = {
    exec: (sql) => raw.exec(sql),
    query: (sql) => wrapStmt(raw.prepare(sql)),
    prepare: (sql) => wrapStmt(raw.prepare(sql)),
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    transaction: (fn) => {
      const runner = (...args) => {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const result = fn(...args)
          raw.exec('COMMIT')
          return result
        } catch (error) {
          raw.exec('ROLLBACK')
          throw error
        }
      }
      runner.immediate = runner
      return runner
    },
    close: () => raw.close(),
  }
  return { root, raw, shim, db: wrapBunDatabase(shim) }
}

function buildSchema(raw, version) {
  raw.exec('PRAGMA foreign_keys=ON')
  for (const [index, sql] of MIGRATIONS.slice(0, version).entries()) {
    raw.exec(sql)
    raw.prepare('INSERT INTO novera_migrations VALUES(?,?)').run(index + 1, 1000)
  }
  raw.exec('PRAGMA user_version=' + version)
}

function applyV11(raw) {
  raw.exec(MIGRATIONS[10])
  raw.prepare('INSERT INTO novera_migrations VALUES(11,2000)').run()
  raw.exec('PRAGMA user_version=11')
}

function backupStoreFor(root, shim) {
  const dir = join(root, 'backups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return createBackupStore(shim, {
    backupsDir: () => dir,
    preRestoreSnapshot: () => 'pre-restore-test.db',
  })
}

function seedBacklogged(t) {
  const fx = openDb(t)
  buildSchema(fx.raw, 10)
  const source = randomUUID()
  fx.raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(SCOPE)
  fx.raw.prepare("INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'runner','fact','verified-project',0,0)").run(SCOPE)
  fx.raw.prepare('INSERT INTO observations(scope,source,task) VALUES(?,?,?)').run(SCOPE, source, TASK)
  fx.raw.prepare('INSERT INTO evidence(scope,source,memory) VALUES(?,?,1)').run(SCOPE, source)
  applyV11(fx.raw)
  return fx
}

function writeArchive(dir, name, schemaVersion, records) {
  const manifest = Buffer.from(JSON.stringify({
    archiveVersion: 1,
    schemaVersion,
    createdAt: 1,
    scopeKind: 'project',
    counts: { memories: records.length, evidence: 0, projects: 0 },
  }), 'utf8')
  const memories = Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''), 'utf8')
  const projects = Buffer.from('[]', 'utf8')
  const evidence = Buffer.from('', 'utf8')
  const sha = (buf) => createHash('sha256').update(buf).digest('hex')
  const checksums = Buffer.from(JSON.stringify({
    'manifest.json': sha(manifest),
    'projects/projects.json': sha(projects),
    'memory/memories.jsonl': sha(memories),
    'learning/evidence.jsonl': sha(evidence),
  }), 'utf8')
  writeFileSync(join(dir, name), writeZip([
    { name: 'manifest.json', data: manifest },
    { name: 'checksums.json', data: checksums },
    { name: 'projects/projects.json', data: projects },
    { name: 'memory/memories.jsonl', data: memories },
    { name: 'learning/evidence.jsonl', data: evidence },
  ]), { mode: 0o600 })
}

test('regression 1: export ∈ {suspect, conflicted, retired, candidate, quarantined, invalidated, archived} round-trips through archive v4 in merge and replace', async (t) => {
  const fx = seedBacklogged(t)
  const { backupStore } = { backupStore: backupStoreFor(fx.root, fx.shim) }
  const exported = exportScopeToZip(backupStore, SCOPE, 'project', 1000)
  assert.equal(exported.counts.memories, 1)
  const entries = readZip(readFileSync(join(backupStore.backupsDir(), exported.archiveName)))
  const line = JSON.parse(entries.get('memory/memories.jsonl').toString('utf8').trim())
  assert.equal(line.status, 'suspect')
  assert.equal(line.epistemicClass, 'verified_observation')
  assert.equal(line.typedKey, 'claim:runner')

  // replace restores memory and keeps suspect state
  const replaceStaged = stageRestoreArchive(backupStore, SCOPE, exported.archiveName, 'replace')
  assert.equal(replaceStaged.ok, true)
  backupStore.applyRestore({ scope: SCOPE, mode: 'replace', records: replaceStaged.staged.records })
  assert.equal(fx.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).n, 1)
  const restored = fx.raw.prepare("SELECT status, epistemic_class FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE)
  assert.equal(restored.status, 'suspect')
  assert.equal(restored.epistemic_class, 'verified_observation')

  // merge into cleared scope carries the same non-active state
  fx.raw.prepare("DELETE FROM memories WHERE scope=?").run(SCOPE)
  fx.raw.prepare("DELETE FROM memory_claims WHERE scope=?").run(SCOPE)
  const mergeStaged = stageRestoreArchive(backupStore, SCOPE, exported.archiveName, 'merge')
  assert.equal(mergeStaged.ok, true)
  backupStore.applyRestore({ scope: SCOPE, mode: 'merge', records: mergeStaged.staged.records })
  assert.equal(fx.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).n, 1)
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).status, 'suspect')
})

test('regression 1b: merge keeps existing nonactive rows and replace re-imports them with their claim status preserved', async (t) => {
  const fx = seedBacklogged(t)
  const store = backupStoreFor(fx.root, fx.shim)
  const exported = exportScopeToZip(store, SCOPE, 'project', 1000)
  const staged = stageRestoreArchive(store, SCOPE, exported.archiveName, 'merge')
  assert.equal(staged.ok, true)
  // duplicate merge skips existing active fact
  const merged = store.applyRestore({ scope: SCOPE, mode: 'merge', records: staged.staged.records })
  assert.equal(merged.skippedDuplicate, 1)
  assert.equal(merged.imported, 0)
  // replace re-imports and keeps the non-active status
  const stagedReplace = stageRestoreArchive(store, SCOPE, exported.archiveName, 'replace')
  const replaced = store.applyRestore({ scope: SCOPE, mode: 'replace', records: stagedReplace.staged.records })
  assert.equal(replaced.imported, 1)
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).status, 'suspect')
})

test('regression 1c: legacy v3 import with verified-project origin stays suspect/imported', async (t) => {
  const fx = seedBacklogged(t)
  const store = backupStoreFor(fx.root, fx.shim)
  const dir = join(fx.root, 'backups')
  const record = {
    fact: 'manager', revision: 1, body: 'manager: npm', kind: 'fact', origin: 'verified-project',
    createdAt: 1000, updatedAt: 1000, sources: [{ source: randomUUID(), task: TASK }],
  }
  writeArchive(dir, 'legacy-v3.zip', 3, [record])
  const staged = stageRestoreArchive(store, SCOPE, 'legacy-v3.zip', 'replace')
  assert.equal(staged.ok, true)
  store.applyRestore({ scope: SCOPE, mode: 'replace', records: staged.staged.records })
  const row = fx.raw.prepare(
    "SELECT c.status, c.epistemic_class FROM memory_claims c WHERE c.scope=? AND c.fact='manager'",
  ).get(SCOPE)
  assert.deepEqual({ status: row.status, epistemic_class: row.epistemic_class }, {
    status: 'suspect', epistemic_class: 'imported',
  })
})

test('regression 1d: every claim status round-trips through archive v4 replace without elevation', (t) => {
  for (const status of ['candidate', 'active', 'suspect', 'conflicted', 'quarantined', 'invalidated', 'retired', 'archived']) {
    const fx = openDb(t)
    buildSchema(fx.raw, 11)
    const fingerprint = 'c'.repeat(64)
    fx.raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(SCOPE)
    fx.raw.prepare("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?,'runner','fact','verified_observation',0,0)").run(SCOPE)
    fx.raw.prepare(
      `INSERT INTO memory_claims(scope,fact,status,epistemic_class,typed_key,user_override,fingerprint,
         recorded_at,valid_until,last_verified_at)
       VALUES(?,'runner',?,'verified_observation','claim:runner',0,?,1000,NULL,2000)`,
    ).run(SCOPE, status, fingerprint)
    const source = randomUUID()
    fx.raw.prepare('INSERT INTO observations(scope,source,task) VALUES(?,?,?)').run(SCOPE, source, TASK)
    fx.raw.prepare('INSERT INTO evidence(scope,source,memory) VALUES(?,?,1)').run(SCOPE, source)
    const store = backupStoreFor(fx.root, fx.shim)
    const exported = exportScopeToZip(store, SCOPE, 'project', 1000)
    assert.equal(exported.counts.memories, 1, status)
    const entries = readZip(readFileSync(join(store.backupsDir(), exported.archiveName)))
    const line = JSON.parse(entries.get('memory/memories.jsonl').toString('utf8').trim())
    assert.equal(line.status, status, status)
    assert.equal(line.epistemicClass, 'verified_observation', status)
    assert.equal(line.fingerprint, fingerprint, status)
    assert.equal(line.typedKey, 'claim:runner', status)
    const staged = stageRestoreArchive(store, SCOPE, exported.archiveName, 'replace')
    assert.equal(staged.ok, true, status)
    store.applyRestore({ scope: SCOPE, mode: 'replace', records: staged.staged.records })
    const restored = fx.raw.prepare(
      "SELECT status, epistemic_class, fingerprint FROM memory_claims WHERE scope=? AND fact='runner'",
    ).get(SCOPE)
    assert.deepEqual(
      { status: restored.status, epistemic_class: restored.epistemic_class, fingerprint: restored.fingerprint },
      { status, epistemic_class: 'verified_observation', fingerprint },
      status,
    )
    assert.equal(fx.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).n, 1, status)
  }
})

test('regression 2: older revision 1 observation cannot activate retained newer revision 7 suspect content nor replace its fingerprint', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const { memory, sqlite } = { memory: scopedMemory(fx.shim)(SCOPE), sqlite: fx.shim }
  void sqlite
  const prepare = (revision, value, source, fingerprint) => memory.prepare({
    owner: SCOPE, origin: 'verified-project', source, task: TASK, revision,
    facts: { runner: value }, ...(fingerprint ? { fingerprint } : {}),
  })
  const oldFingerprint = 'a'.repeat(64)
  const newFingerprint = 'b'.repeat(64)
  assert.equal(prepare(7, 'vitest', randomUUID(), newFingerprint)(), true)
  fx.raw.prepare("UPDATE memory_claims SET status='suspect', fingerprint=? WHERE scope=? AND fact='runner'").run(newFingerprint, SCOPE)
  assert.equal(fx.raw.prepare("SELECT body FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).body, 'runner: vitest')
  const result = prepare(1, 'jest', randomUUID(), oldFingerprint)
  result()
  const claim = fx.raw.prepare("SELECT status, fingerprint FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE)
  assert.equal(claim.status, 'suspect')
  assert.equal(claim.fingerprint, newFingerprint)
  const active = fx.raw.prepare("SELECT body, revision FROM memories WHERE scope=? AND fact='runner' AND active=1").all(SCOPE)
  assert.equal(active.some(r => r.body === 'runner: vitest'), true)
  assert.equal(active.some(r => r.body === 'runner: jest'), false)
})

test('regression 2b: current newer revision verification still activates and replaces fingerprint', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const memory = scopedMemory(fx.shim)(SCOPE)
  const oldFingerprint = 'a'.repeat(64)
  const newFingerprint = 'b'.repeat(64)
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 7, facts: { runner: 'vitest' }, fingerprint: oldFingerprint,
  })(), true)
  fx.raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact='runner'").run(SCOPE)
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 8, facts: { runner: 'vitest' }, fingerprint: newFingerprint,
  })(), true)
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).status, 'active')
  assert.equal(fx.raw.prepare("SELECT fingerprint FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).fingerprint, newFingerprint)
})

test('regression 2c: revision conflict handling with equal revision disagreement remains conflicted', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const memory = scopedMemory(fx.shim)(SCOPE)
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 2, facts: { runner: 'vitest' },
  })(), true)
  // Equal-order disagreement with current revision must conflict
  memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 2, facts: { runner: 'jest' },
  })()
  const claim = fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE)
  assert.equal(claim.status, 'conflicted')
})

test('regression 3: migrated V11 verified fact can be activated by applicable verification because backfill is bookkeeping', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 10)
  fx.raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(SCOPE)
  applyV11(fx.raw)
  // V11 backfill must mark dropped-in metadata as non-manual bookkeeping.
  assert.equal(fx.raw.prepare("SELECT updated_at FROM memory_meta WHERE scope=? AND fact='runner'").get(SCOPE).updated_at, 0)
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).status, 'suspect')
  const memory = scopedMemory(fx.shim)(SCOPE)
  // Fresh applicable verification of the same fact must be able to activate it.
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 2, facts: { runner: 'vitest' },
  })(), true)
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).status, 'active')
  assert.equal(fx.raw.prepare("SELECT body FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).body, 'runner: vitest')
})

test('regression 3b: genuine explicit manual edit of automatic fact remains protected', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const memory = scopedMemory(fx.shim)(SCOPE)
  const privateStore = createPrivateStore(fx.shim)
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 1, facts: { runner: 'vitest' },
  })(), true)
  privateStore.runImmediate(() => privateStore.edit(SCOPE, 'runner', 'runner: pytest', 2000, { redactPrevious: false }))
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 2, facts: { runner: 'vitest' },
  })(), false)
  assert.equal(privateStore.getByFact(SCOPE, 'runner').body, 'runner: pytest')
})

test('regression 3c: genuine manual choices remain protected in both write orders', (t) => {
  for (const order of ['manual-first', 'verify-first']) {
    const fx = openDb(t)
    buildSchema(fx.raw, 11)
    const memory = scopedMemory(fx.shim)(SCOPE)
    const privateStore = createPrivateStore(fx.shim)
    if (order === 'manual-first') {
      privateStore.remember(SCOPE, { kind: 'decision', body: 'runner: pytest' }, 1000)
      assert.equal(memory.prepare({
        owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
        revision: 1, facts: { runner: 'vitest' },
      })(), false)
    } else {
      assert.equal(memory.prepare({
        owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
        revision: 1, facts: { runner: 'vitest' },
      })(), true)
      privateStore.remember(SCOPE, { kind: 'decision', body: 'runner: pytest' }, 1000)
      assert.equal(memory.prepare({
        owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
        revision: 2, facts: { runner: 'vitest' },
      })(), false)
      assert.equal(privateStore.getByFact(SCOPE, 'runner'), undefined)
    }
  }
})

test('regression 3d: migration keeps evidence, rowids and FTS intact', (t) => {
  const fx = seedBacklogged(t)
  assert.equal(fx.raw.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  assert.deepEqual(fx.raw.prepare('SELECT memory FROM evidence').all().map(r => r.memory), [1])
  assert.equal(fx.raw.prepare("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH 'vitest'").get().n, 1)
})

test('regression 3e: preexisting manually edited automatic fact stays protected after V11 migration', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 10)
  fx.raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(SCOPE)
  fx.raw.prepare(
    "INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'runner','fact','verified-project',1000,5000)",
  ).run(SCOPE)
  applyV11(fx.raw)
  const memory = scopedMemory(fx.shim)(SCOPE)
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 2, facts: { runner: 'jest' },
  })(), false)
  assert.equal(fx.raw.prepare("SELECT body FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).body, 'runner: vitest')
})

test('regression 4: claim changing mid-destination callback fails closed for suspect, retired and conflicted', (t) => {
  for (const status of ['suspect', 'retired', 'conflicted']) {
    const fx = openDb(t)
    buildSchema(fx.raw, 11)
    const memory = scopedMemory(fx.shim)(SCOPE)
    memory.prepare({
      owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
      revision: 1, facts: { runner: 'vitest' },
    })()
    let calls = 0
    const route = () => {
      calls++
      if (calls === 2) {
        fx.raw.prepare("UPDATE memory_claims SET status=? WHERE scope=? AND fact='runner'").run(status, SCOPE)
      }
      return { purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope: SCOPE }
    }
    const result = memory.retrieve('vitest', route)
    assert.equal(result, undefined, status)
  }
})

test('regression 5: active-claim eligibility happens before SQL candidate LIMIT so inactive high-ranked matches do not hide eligible match', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const eligibleId = privateStore.remember(SCOPE, { kind: 'fact', body: 'violet icons eligible sentinel' }, 1000).id
  for (let i = 0; i < 8; i++) {
    const item = privateStore.remember(SCOPE, { kind: 'fact', body: `violet icons inactive ${i}` }, 1000)
    fx.raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
  }
  const withLimit = privateStore.searchTermsWithScores(SCOPE, ['violet', 'icons'], { limit: 1 })
  assert.equal(withLimit.length, 1)
  assert.equal(withLimit[0].item.id, eligibleId)
})

test('regression 5b: context retrieval finds eligible match beyond many inactive high-ranked matches and remains read-only', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const eligible = privateStore.remember(SCOPE, { kind: 'fact', body: 'violet icons eligible sentinel' }, 1000)
  for (let i = 0; i < 8; i++) {
    const item = privateStore.remember(SCOPE, { kind: 'fact', body: `violet icons inactive ${i}` }, 1000)
    fx.raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
  }
  const deps = {
    privateStore,
    grants: { policyRevision: () => 0, canDisclose: () => true },
  }
  const before = fx.raw.prepare('SELECT total_changes() AS n').get().n
  const retriever = createContextRetriever(deps)
  const block = retriever.retrieveForChat({
    projectScope: SCOPE, worktree: fx.root, queryText: 'violet icons',
    destination: 'local/model', isApprovedLocal: true, userMessageId: 'u-1',
  })
  assert.match(block ?? '', /violet icons eligible sentinel/)
  const after = fx.raw.prepare('SELECT total_changes() AS n').get().n
  assert.equal(after, before)
})

test('regression 5c: final check catches mid-read claim state change after SQL eligibility', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const item = privateStore.remember(SCOPE, { kind: 'fact', body: 'violet icons eligible sentinel' }, 1000)
  const original = privateStore.searchTermsWithScores
  privateStore.searchTermsWithScores = (...args) => {
    const rows = original(...args)
    fx.raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
    return rows
  }
  const retriever = createContextRetriever({
    privateStore,
    grants: { policyRevision: () => 0, canDisclose: () => true },
  })
  const block = retriever.retrieveForChat({
    projectScope: SCOPE, worktree: fx.root, queryText: 'violet icons',
    destination: 'local/model', isApprovedLocal: true, userMessageId: 'u-1',
  })
  assert.equal(block, undefined)
})

test('regression 6: edit conflicted claim to active returns and persists actual status', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const item = privateStore.remember(SCOPE, { kind: 'fact', body: 'manager: npm sentinel' }, 1000)
  fx.raw.prepare("UPDATE memory_claims SET status='conflicted' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
  const edited = privateStore.edit(SCOPE, item.fact, 'manager: pnpm sentinel', 2000, { redactPrevious: false })
  assert.equal(edited?.status, 'active')
  assert.equal(fx.raw.prepare("SELECT status FROM memory_claims WHERE scope=? AND fact=?").get(SCOPE, item.fact).status, 'active')
})

test('final regression 1: stale revisions preserve both metadata tables and manual decision protection', (t) => {
  for (const retainedClass of ['verified_observation', 'imported']) {
    const fx = openDb(t)
    buildSchema(fx.raw, 11)
    const memory = scopedMemory(fx.shim)(SCOPE)
    const privateStore = createPrivateStore(fx.shim)
    const observe = (revision, epistemicClass) => memory.prepare({
      owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
      revision, facts: { runner: 'vitest' }, epistemicClass, fingerprint: 'a'.repeat(64),
    })()
    assert.equal(observe(7, retainedClass), true)
    const metadata = () => ({
      meta: fx.raw.prepare("SELECT * FROM memory_meta WHERE scope=? AND fact='runner'").get(SCOPE),
      claim: fx.raw.prepare("SELECT * FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE),
    })
    const before = metadata()
    observe(1, retainedClass === 'imported' ? 'verified_observation' : 'imported')
    assert.deepEqual(metadata(), before, retainedClass)
    if (retainedClass === 'verified_observation') {
      privateStore.remember(SCOPE, { kind: 'decision', body: 'runner: pytest' }, 1000)
      assert.equal(privateStore.getByFact(SCOPE, 'runner'), undefined)
      assert.equal(observe(8, 'verified_observation'), false)
      assert.deepEqual(privateStore.list(SCOPE, { limit: 50, offset: 0 }).items.map(item => item.body), ['runner: pytest'])
    }
  }
})

test('final regression 2: manual edits pin every epistemic class without changing provenance or verification', (t) => {
  for (const epistemicClass of ['imported', 'verified_observation', 'agent_inferred', 'derived', 'user_asserted']) {
    for (const nowMs of [0, 2000]) {
      const fx = openDb(t)
      buildSchema(fx.raw, 11)
      const memory = scopedMemory(fx.shim)(SCOPE)
      const privateStore = createPrivateStore(fx.shim)
      memory.prepare({
        owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
        revision: 1, facts: { runner: 'vitest' }, epistemicClass: 'imported',
      })()
      fx.raw.prepare("UPDATE memory_meta SET epistemic_class=? WHERE scope=? AND fact='runner'").run(epistemicClass, SCOPE)
      fx.raw.prepare("UPDATE memory_claims SET epistemic_class=?, last_verified_at=123 WHERE scope=? AND fact='runner'").run(epistemicClass, SCOPE)
      const edited = privateStore.edit(SCOPE, 'runner', 'runner: pytest', nowMs, { redactPrevious: nowMs === 0 })
      assert.equal(edited.userOverride, true, epistemicClass)
      assert.equal(edited.epistemicClass, epistemicClass)
      assert.equal(edited.status, 'suspect')
      assert.equal(privateStore.getByFact(SCOPE, 'runner').userOverride, true)
      assert.equal(fx.raw.prepare("SELECT last_verified_at FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).last_verified_at, 123)
      const snapshot = () => ({
        meta: fx.raw.prepare("SELECT * FROM memory_meta WHERE scope=? AND fact='runner'").get(SCOPE),
        claim: fx.raw.prepare("SELECT * FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE),
        evidence: fx.raw.prepare('SELECT * FROM evidence WHERE scope=?').all(SCOPE),
      })
      const before = snapshot()
      for (const incomingClass of ['verified_observation', 'imported']) {
        assert.equal(memory.prepare({
          owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
          revision: 9, facts: { runner: 'jest' }, epistemicClass: incomingClass,
        })(), false, `${epistemicClass} at ${nowMs}`)
        assert.deepEqual(snapshot(), before)
        assert.equal(privateStore.getByFact(SCOPE, 'runner').body, 'runner: pytest')
      }
    }
  }
})

test('final regression 2b: imported timestamps allow second and later automatic verifications', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const store = backupStoreFor(fx.root, fx.shim)
  store.applyRestore({ scope: SCOPE, mode: 'merge', records: [{
    fact: 'runner', revision: 1, body: 'runner: vitest', kind: 'fact', origin: 'verified-project',
    epistemicClass: 'imported', status: 'suspect', createdAt: 1000, updatedAt: 2000, sources: [],
  }] })
  const memory = scopedMemory(fx.shim)(SCOPE)
  const privateStore = createPrivateStore(fx.shim)
  for (const [revision, runner] of [[2, 'jest'], [3, 'pytest'], [4, 'pytest']]) {
    assert.equal(memory.prepare({
      owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
      revision, facts: { runner },
    })(), true, `Automatic verification at revision ${revision}`)
    const current = privateStore.getByFact(SCOPE, 'runner')
    assert.equal(current.body, `runner: ${runner}`)
    assert.equal(current.revision, revision)
    assert.equal(current.epistemicClass, 'verified_observation')
    assert.equal(current.status, 'active')
    assert.equal(current.userOverride, false)
  }
  const current = privateStore.getByFact(SCOPE, 'runner')
  assert.equal(current.createdAt, 1000)
  assert.equal(current.updatedAt, 0)
})

test('imported timestamp regression: genuine manual edits block prepared and future verification commits', (t) => {
  for (const verifyFirst of [false, true]) {
    for (const nowMs of [0, 3000]) {
      const fx = openDb(t)
      buildSchema(fx.raw, 11)
      backupStoreFor(fx.root, fx.shim).applyRestore({ scope: SCOPE, mode: 'merge', records: [{
        fact: 'runner', revision: 1, body: 'runner: vitest', kind: 'fact', origin: 'verified-project',
        epistemicClass: 'imported', status: 'suspect', createdAt: 1000, updatedAt: 2000, sources: [],
      }] })
      const memory = scopedMemory(fx.shim)(SCOPE)
      const privateStore = createPrivateStore(fx.shim)
      const prepare = revision => memory.prepare({
        owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
        revision, facts: { runner: 'jest' },
      })
      if (verifyFirst) assert.equal(prepare(2)(), true)
      const pending = prepare(10)
      const edited = privateStore.edit(SCOPE, 'runner', 'runner: pytest', nowMs)
      assert.equal(edited.userOverride, true)
      assert.equal(edited.epistemicClass, verifyFirst ? 'verified_observation' : 'imported')
      assert.equal(pending(), false)
      assert.equal(prepare(11)(), false)
      assert.deepEqual(privateStore.getByFact(SCOPE, 'runner'), edited)
    }
  }
})

test('final regression 2c: imported manual edit stays pinned after a v4 archive round trip', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const memory = scopedMemory(fx.shim)(SCOPE)
  const privateStore = createPrivateStore(fx.shim)
  memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 1, facts: { runner: 'vitest' }, epistemicClass: 'imported',
  })()
  privateStore.edit(SCOPE, 'runner', 'runner: pytest', 2000)
  const store = backupStoreFor(fx.root, fx.shim)
  const exported = exportScopeToZip(store, SCOPE, 'project', 3000)
  const staged = stageRestoreArchive(store, SCOPE, exported.archiveName, 'replace')
  assert.equal(staged.ok, true)
  store.applyRestore({ scope: SCOPE, mode: 'replace', records: staged.staged.records })
  const restored = privateStore.getByFact(SCOPE, 'runner')
  assert.equal(restored.userOverride, true)
  assert.equal(restored.epistemicClass, 'imported')
  assert.equal(restored.status, 'suspect')
  assert.equal(memory.prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: restored.revision + 1, facts: { runner: 'jest' },
  })(), false)
  assert.equal(privateStore.getByFact(SCOPE, 'runner').body, 'runner: pytest')
})

test('final regression 2d: an explicit decision cannot retire an owner-edited automatic fact', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  scopedMemory(fx.shim)(SCOPE).prepare({
    owner: SCOPE, origin: 'verified-project', source: randomUUID(), task: TASK,
    revision: 1, facts: { runner: 'vitest' },
  })()
  const privateStore = createPrivateStore(fx.shim)
  privateStore.edit(SCOPE, 'runner', 'runner: pytest', 0)
  privateStore.remember(SCOPE, { kind: 'decision', body: 'runner: jest' }, 1000)
  assert.equal(privateStore.getByFact(SCOPE, 'runner')?.body, 'runner: pytest')
})

test('final regression 3: owner management sees nonactive claims while automatic retrieval filters them before LIMIT', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const eligible = privateStore.remember(SCOPE, { kind: 'fact', body: 'violet icons eligible sentinel with additional descriptive words' }, 1000)
  const statuses = ['candidate', 'suspect', 'conflicted', 'quarantined', 'invalidated', 'retired', 'archived']
  const nonactive = statuses.map(status => {
    const item = privateStore.remember(SCOPE, { kind: 'fact', body: `violet icons ${status}` }, 1000)
    fx.raw.prepare('UPDATE memory_claims SET status=? WHERE scope=? AND fact=?').run(status, SCOPE, item.fact)
    return item
  })
  privateStore.remember(randomUUID(), { kind: 'fact', body: 'violet icons other scope' }, 1000)
  const listed = privateStore.list(SCOPE, { limit: 50, offset: 0 })
  assert.equal(listed.total, 8)
  assert.equal(listed.items.length, 8)
  assert.deepEqual(new Set(listed.items.map(item => item.status)), new Set(['active', ...statuses]))
  assert.equal(privateStore.list(SCOPE, { limit: 1, offset: 7 }).items[0].id, eligible.id)
  const searched = privateStore.search(SCOPE, 'violet', { limit: 50 })
  assert.deepEqual(new Set(searched.map(item => item.id)), new Set(listed.items.map(item => item.id)))
  assert.notEqual(privateStore.search(SCOPE, 'violet', { limit: 1 })[0].id, eligible.id)
  assert.deepEqual(privateStore.searchTerms(SCOPE, ['violet'], { limit: 1 }).map(item => item.id), [eligible.id])
  assert.deepEqual(privateStore.searchTermsWithScores(SCOPE, ['violet'], { limit: 1 }).map(row => row.item.id), [eligible.id])
  const block = createContextRetriever({
    privateStore, grants: { policyRevision: () => 0, canDisclose: () => true },
  }).retrieveForChat({
    projectScope: SCOPE, worktree: fx.root, queryText: 'violet icons',
    destination: 'local/model', isApprovedLocal: true, userMessageId: 'owner-visibility',
  })
  assert.match(block ?? '', /eligible sentinel/)
  for (const status of statuses) assert.ok(!block.includes(`icons ${status}`), status)
  const legacyBlock = scopedMemory(fx.shim)(SCOPE).retrieve('violet', () => ({
    purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope: SCOPE,
  }))
  assert.match(legacyBlock ?? '', /eligible sentinel/)
  for (const status of statuses) assert.ok(!legacyBlock.includes(`icons ${status}`), status)
  const edited = privateStore.edit(SCOPE, nonactive[1].fact, 'violet icons owner edited', 2000)
  assert.equal(edited.status, 'suspect')
  assert.equal(privateStore.search(SCOPE, 'owner edited', { limit: 50 })[0].id, edited.id)
  assert.equal(privateStore.forget(SCOPE, nonactive[0].fact), true)
  assert.equal(privateStore.list(SCOPE, { limit: 50, offset: 0 }).total, 7)
  assert.equal(privateStore.getByFact(SCOPE, nonactive[0].fact), undefined)
})

test('final regression 3b: nonactive owner entries cannot crowd out an active checkpoint reference', (t) => {
  const fx = openDb(t)
  buildSchema(fx.raw, 11)
  const privateStore = createPrivateStore(fx.shim)
  const continuity = createContinuityStore(fx.shim)
  const eligible = privateStore.remember(SCOPE, { kind: 'fact', body: 'Use violet icons' })
  let nonactive
  for (let i = 0; i < 51; i++) {
    nonactive = privateStore.remember(SCOPE, { kind: 'fact', body: `Inactive reference ${i}` })
    fx.raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?").run(SCOPE, nonactive.fact)
  }
  continuity.upsertCheckpoint({
    scope: SCOPE, worktree: fx.root, sessionId: 'previous', status: 'open', goal: 'Resume icon work',
    currentState: 'Pending', completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [],
    memoryRefs: [eligible.fact, nonactive.fact],
  })
  const block = createContextRetriever({
    privateStore, continuity, grants: { policyRevision: () => 0, canDisclose: () => true },
  }).retrieveForChat({
    projectScope: SCOPE, worktree: fx.root, sessionId: 'current', queryText: 'resume checkpoint',
    destination: 'local/model', isApprovedLocal: true,
  })
  assert.ok(block?.includes(`Refs: ${eligible.fact}`))
  assert.ok(!block.includes(nonactive.fact))
})
