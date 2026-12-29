import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createBootstrapRunner } from '../../dist/continuity/bootstrap.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createTurnRetriever } from '../../dist/retrieval/turn-cache.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { checkSchema } from '../../dist/storage/index.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const SCOPE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

function openCompatSqlite() {
  const raw = new DatabaseSync(':memory:')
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
      const runner = () => {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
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
  return { raw, shim, db: wrapBunDatabase(shim) }
}

function buildSchema(raw, version) {
  raw.exec('PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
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

function seedV10(raw) {
  buildSchema(raw, 10)
  raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(SCOPE)
  raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(2,?,'mem:u1',1,'runner: pytest',1)").run(SCOPE)
  raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(3,?,'manager',1,'manager: npm',1)").run(SCOPE)
  raw.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(4,?,'mem:gone',1,'old body',0)").run(SCOPE)
  raw.prepare("INSERT INTO observations(scope,source,task) VALUES(?,'src-1','task-1')").run(SCOPE)
  raw.prepare('INSERT INTO evidence(scope,source,memory) VALUES(?,?,1)').run(SCOPE, 'src-1')
  raw.prepare("INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'runner','fact','verified-project',0,0)").run(SCOPE)
  raw.prepare("INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'mem:u1','decision','explicit-user',1000,1000)").run(SCOPE)
  raw.prepare(`INSERT INTO checkpoints(
    id,scope,worktree,session_id,revision,status,goal,current_state,completed_work,decisions,
    blockers,open_tasks,next_steps,memory_refs,model_id,resumed,created_at,updated_at
  ) VALUES('cp-1',?,'/tmp/wt','s-1',1,'open','Carry v11 goal','State', '[]', '["Keep memory_claims as side table"]',
    '[]','[]','[]','[]',NULL,0,1000,1000)`).run(SCOPE)
}

test('V11 migrates populated V10 preserving evidence, rowids, FTS, manual decisions, and backfilling claims', () => {
  const { raw, shim } = openCompatSqlite()
  try {
    seedV10(raw)
    assert.equal(checkSchema(shim), 'ok')
    applyV11(raw)
    assert.equal(checkSchema(shim), 'ok')
    assert.equal(raw.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
    assert.deepEqual(raw.prepare('SELECT id FROM memories ORDER BY id').all().map((r) => r.id), [1, 2, 3, 4])
    assert.deepEqual(raw.prepare('SELECT memory FROM evidence').all().map((r) => r.memory), [1])
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH 'vitest'").get().n, 1)

    const metaColumns = raw.prepare('PRAGMA table_info(memory_meta)').all().map((r) => r.name)
    assert.ok(metaColumns.includes('epistemic_class'))
    assert.equal(metaColumns.includes('origin'), false)
    const meta = Object.fromEntries(raw.prepare('SELECT fact, kind, epistemic_class FROM memory_meta WHERE scope=?').all(SCOPE)
      .map((r) => [r.fact, r]))
    assert.equal(meta['mem:u1'].epistemic_class, 'user_asserted')
    assert.equal(meta['mem:u1'].kind, 'decision')
    assert.equal(meta.runner.epistemic_class, 'verified_observation')
    assert.equal(meta.manager.epistemic_class, 'verified_observation')
    assert.equal(meta['mem:gone'], undefined)

    const liveCaptureMeta = raw.prepare("SELECT count(*) AS n FROM memory_meta WHERE scope=? AND fact='manager'").get(SCOPE).n
    assert.equal(liveCaptureMeta, 1)
    const claims = Object.fromEntries(raw.prepare(
      'SELECT fact, status, epistemic_class, typed_key FROM memory_claims WHERE scope=?',
    ).all(SCOPE).map((r) => [r.fact, r]))
    assert.deepEqual({ ...claims.runner }, {
      fact: 'runner', status: 'suspect', epistemic_class: 'verified_observation', typed_key: 'claim:runner',
    })
    assert.deepEqual({ ...claims.manager }, {
      fact: 'manager', status: 'suspect', epistemic_class: 'verified_observation', typed_key: 'claim:manager',
    })
    assert.deepEqual({ ...claims['mem:u1'] }, {
      fact: 'mem:u1', status: 'active', epistemic_class: 'user_asserted', typed_key: null,
    })
    assert.equal(claims['mem:gone'], undefined)

    raw.prepare("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?,'i1','intention','user_asserted',1,1)").run(SCOPE)
    raw.prepare("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?,'p1','pending_correction','agent_inferred',1,1)").run(SCOPE)

    const cp = raw.prepare("SELECT topic_terms, expires_at, card_kind FROM checkpoints WHERE id='cp-1'").get()
    assert.equal(cp.topic_terms, '[]')
    assert.equal(cp.expires_at, null)
    assert.equal(cp.card_kind, 'checkpoint')
    assert.deepEqual(raw.prepare("SELECT rowid FROM checkpoints_fts WHERE checkpoints_fts MATCH 'carry'").all().map((r) => r.rowid), [1])

    raw.prepare(`INSERT INTO checkpoints(
      id,scope,worktree,session_id,revision,status,goal,current_state,completed_work,decisions,
      blockers,open_tasks,next_steps,memory_refs,model_id,resumed,created_at,updated_at
    ) VALUES('cp-2',?,'/tmp/wt','s-2',1,'open','triggerinsert goal','State','[]','[]','[]','[]','[]','[]',NULL,0,1000,1000)`).run(SCOPE)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'triggerinsert'").get().n, 1)
    raw.prepare("UPDATE checkpoints SET goal='triggerupdate goal' WHERE id='cp-2'").run()
    assert.equal(raw.prepare("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'triggerinsert'").get().n, 0)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'triggerupdate'").get().n, 1)
    raw.prepare("DELETE FROM checkpoints WHERE id='cp-2'").run()
    assert.equal(raw.prepare("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'triggerupdate'").get().n, 0)
  } finally {
    raw.close()
  }
})

test('V11 rolls back midway when checkpoints_fts creation fails', () => {
  const { raw, shim } = openCompatSqlite()
  try {
    seedV10(raw)
    raw.exec('CREATE TABLE checkpoints_fts(present INTEGER)')
    assert.equal(checkSchema(shim), 'ok')
    assert.throws(() => {
      raw.exec('BEGIN')
      try {
        raw.exec(MIGRATIONS[10])
        raw.exec('COMMIT')
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    })
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 10)
    assert.ok(raw.prepare('PRAGMA table_info(memory_meta)').all().some((r) => r.name === 'origin'))
    assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='memory_claims'").get().n, 0)
    assert.equal(raw.prepare('SELECT count(*) AS n FROM evidence').get().n, 1)
    assert.equal(checkSchema(shim), 'ok')
  } finally {
    raw.close()
  }
})

test('checkSchema validates V11 columns, CHECK clauses, triggers, and version-correct V1-V10 shapes', () => {
  for (let version = 1; version <= 11; version++) {
    const { raw, shim } = openCompatSqlite()
    try {
      buildSchema(raw, version)
      assert.equal(checkSchema(shim), 'ok', `version ${version}`)
    } finally {
      raw.close()
    }
  }

  const { raw, shim } = openCompatSqlite()
  try {
    buildSchema(raw, 11)
    assert.equal(checkSchema(shim), 'ok')
    const triggers = raw.prepare("SELECT name FROM sqlite_schema WHERE type IN ('trigger','index') AND name IN ('cp_fts_ai','cp_fts_au','cp_fts_ad','memory_claims_typed_key')").all().map((r) => r.name).sort()
    assert.deepEqual(triggers, ['cp_fts_ad', 'cp_fts_ai', 'cp_fts_au', 'memory_claims_typed_key'])
    const invalidMutations = [
      () => raw.exec(`DROP TABLE memory_meta; CREATE TABLE memory_meta(
        scope TEXT NOT NULL, fact TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
        epistemic_class TEXT NOT NULL CHECK(epistemic_class IN ('verified_observation','user_asserted','agent_inferred','imported','derived')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT`),
      () => raw.exec(`DROP TABLE memory_meta; CREATE TABLE memory_meta(
        scope TEXT NOT NULL, fact TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note','intention','pending_correction')),
        origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT`),
      () => raw.exec('ALTER TABLE memory_claims DROP COLUMN fingerprint'),
      () => raw.exec('DROP TRIGGER cp_fts_ad'),
      () => raw.exec('DROP INDEX admission_items_source'),
    ]
    const missingMeta = openCompatSqlite()
    try {
      buildSchema(missingMeta.raw, 10)
      missingMeta.raw.exec(`INSERT INTO memories(id,scope,fact,revision,body,active)
        VALUES(10,'${SCOPE}','manager',1,'manager: npm',1)`)
      applyV11(missingMeta.raw)
      const row = missingMeta.raw.prepare(
        "SELECT m.kind, m.epistemic_class, c.status, c.epistemic_class AS claim_class FROM memory_meta m JOIN memory_claims c USING(scope, fact) WHERE m.fact='manager'",
      ).get()
      assert.deepEqual({ ...row }, {
        kind: 'fact', epistemic_class: 'verified_observation', status: 'suspect', claim_class: 'verified_observation',
      })
    } finally {
      missingMeta.raw.close()
    }
    for (const mutate of invalidMutations) {
      raw.exec('SAVEPOINT probe')
      mutate()
      assert.equal(checkSchema(shim), 'invalid schema')
      raw.exec('ROLLBACK TO probe; RELEASE probe')
      assert.equal(checkSchema(shim), 'ok')
    }
    assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='checkpoints_fts'").get().n, 1)
  } finally {
    raw.close()
  }

  const v10 = openCompatSqlite()
  try {
    buildSchema(v10.raw, 10)
    v10.raw.exec(`DROP TABLE memory_meta; CREATE TABLE memory_meta(
      scope TEXT NOT NULL, fact TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note','intention','pending_correction')),
      epistemic_class TEXT NOT NULL CHECK(epistemic_class IN ('verified_observation','user_asserted','agent_inferred','imported','derived')),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT`)
    assert.equal(checkSchema(v10.shim), 'invalid schema')
  } finally {
    v10.raw.close()
  }
})

test('live prepare writes meta and claims atomically, marks revision ties conflicted, and protects manual choices', () => {
  const { raw, shim } = openCompatSqlite()
  try {
    buildSchema(raw, 11)
    const memory = scopedMemory(shim)(SCOPE)
    const privateStore = createPrivateStore(shim)
    const prepare = (revision, runner, source) => memory.prepare({
      owner: SCOPE,
      origin: 'verified-project',
      source,
      task: '33333333-3333-4333-8333-333333333333',
      revision,
      facts: { runner },
    })
    assert.equal(prepare(1, 'vitest', '44444444-4444-4444-8444-444444444441')?.(), true)
    let claim = raw.prepare('SELECT status, epistemic_class, typed_key FROM memory_claims WHERE scope=? AND fact=?').get(SCOPE, 'runner')
    assert.deepEqual({ ...claim }, { status: 'active', epistemic_class: 'verified_observation', typed_key: 'claim:runner' })
    assert.equal(raw.prepare('SELECT epistemic_class FROM memory_meta WHERE scope=? AND fact=?').get(SCOPE, 'runner').epistemic_class, 'verified_observation')

    assert.equal(prepare(1, 'jest', '44444444-4444-4444-8444-444444444442')?.(), true)
    claim = raw.prepare('SELECT status FROM memory_claims WHERE scope=? AND fact=?').get(SCOPE, 'runner')
    assert.equal(claim.status, 'conflicted')
    assert.equal(raw.prepare('SELECT count(*) AS n FROM memories WHERE scope=? AND fact=? AND active=1').get(SCOPE, 'runner').n, 0)

    assert.equal(prepare(2, 'pytest', '44444444-4444-4444-8444-444444444443')?.(), true)
    assert.equal(raw.prepare('SELECT status FROM memory_claims WHERE scope=? AND fact=?').get(SCOPE, 'runner').status, 'active')
    assert.equal(raw.prepare('SELECT count(*) AS n FROM evidence').get().n, 3)

    raw.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON memory_claims WHEN NEW.fact='manager' BEGIN SELECT RAISE(ABORT, 'claim-failure'); END")
    assert.throws(() => memory.prepare({
      owner: SCOPE, origin: 'verified-project', source: '44444444-4444-4444-8444-444444444444',
      task: '33333333-3333-4333-8333-333333333333', revision: 1, facts: { manager: 'npm' },
    })(), /claim-failure/)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memories WHERE fact='manager'").get().n, 0)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memory_meta WHERE fact='manager'").get().n, 0)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memory_claims WHERE fact='manager'").get().n, 0)
    raw.exec('DROP TRIGGER fail_claim')

    privateStore.remember(SCOPE, { kind: 'decision', body: 'runner: jest' }, 5000)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).n, 0)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memory_claims WHERE scope=? AND fact='runner'").get(SCOPE).n, 0)
    const manual = privateStore.list(SCOPE, { limit: 10, offset: 0 }).items.find((item) => item.body === 'runner: jest')
    assert.ok(manual)
    assert.equal(manual.origin, 'explicit-user')
    assert.equal(manual.status, 'active')
    assert.equal(manual.epistemicClass, 'user_asserted')
    assert.equal(prepare(3, 'vitest', '44444444-4444-4444-8444-444444444445')?.(), false)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='runner' AND active=1").get(SCOPE).n, 0)

    assert.equal(raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='manager' AND active=1").get(SCOPE).n, 0)
    const explicitItem = raw.prepare("SELECT fact FROM memories WHERE scope=? AND fact LIKE 'mem:%' AND active=1").get(SCOPE)
    assert.ok(explicitItem?.fact)
    assert.equal(raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='mem:explicit'").get(SCOPE).n, 0)
  } finally {
    raw.close()
  }

  const reverse = openCompatSqlite()
  try {
    buildSchema(reverse.raw, 11)
    const memory = scopedMemory(reverse.shim)(SCOPE)
    const privateStore = createPrivateStore(reverse.shim)
    privateStore.remember(SCOPE, { kind: 'decision', body: 'manager: pnpm' }, 1000)
    const apply = memory.prepare({
      owner: SCOPE, origin: 'verified-project', source: '44444444-4444-4444-8444-444444444446',
      task: '33333333-3333-4333-8333-333333333333', revision: 1, facts: { manager: 'npm' },
    })
    assert.equal(apply(), false)
    assert.equal(reverse.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope=? AND fact='manager'").get(SCOPE).n, 0)
    assert.equal(reverse.raw.prepare("SELECT count(*) AS n FROM memory_claims WHERE scope=? AND fact='manager'").get(SCOPE).n, 0)
  } finally {
    reverse.raw.close()
  }
})

test('non-active claims are suppressed from chat, checkpoint refs, and turn-cache reuse', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-v11-suppress-'))
  const { raw, shim } = openCompatSqlite()
  try {
    buildSchema(raw, 11)
    const privateStore = createPrivateStore(shim)
    const continuity = createContinuityStore(shim)
    const item = privateStore.remember(SCOPE, { kind: 'note', body: 'violet icons visible secret' }, 1000)
    continuity.upsertCheckpoint({
      scope: SCOPE, worktree: root, sessionId: 'earlier', status: 'open',
      goal: 'Continue violet icons', currentState: 'Pending', completedWork: [], decisions: [],
      blockers: [], openTasks: [], nextSteps: [], memoryRefs: [item.fact],
    }, 1000)
    const deps = {
      privateStore,
      continuity,
      grants: { policyRevision: () => 0, canDisclose: () => true },
    }
    const context = createContextRetriever(deps)
    const request = {
      projectScope: SCOPE, sessionId: 's-1', worktree: root, queryText: 'violet icons',
      destination: 'local/model', isApprovedLocal: true, userMessageId: 'u-1',
    }
    assert.match(context.retrieveForChat(request), /violet icons visible secret/)
    raw.prepare("UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
    assert.equal(privateStore.getByFact(SCOPE, item.fact).status, 'suspect')
    const route = () => ({ purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope: SCOPE })
    assert.equal(scopedMemory(shim)(SCOPE).retrieve('violet', route), undefined)

    const turns = createTurnRetriever(deps, context.retrieveForChat)
    const first = turns.retrieveForTurn({ ...request, sessionId: 's-2', userMessageId: 'u-2' })
    assert.equal(first?.includes('violet icons visible secret'), false)
    raw.prepare("UPDATE memory_claims SET status='active' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
    const active = turns.retrieveForTurn({ ...request, sessionId: 's-3', userMessageId: 'u-3' })
    assert.match(active, /violet icons visible secret/)
    raw.prepare("UPDATE memory_claims SET status='retired' WHERE scope=? AND fact=?").run(SCOPE, item.fact)
    const reused = turns.retrieveForTurn({ ...request, sessionId: 's-3', userMessageId: 'u-3', trailingRole: 'tool' })
    assert.equal(reused?.includes('violet icons visible secret'), false)
  } finally {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('bootstrap imports verified facts with imported provenance and suspect claims', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-v11-bootstrap-'))
  const canonical = realpathSync(root)
  const { raw, shim } = openCompatSqlite()
  try {
    buildSchema(raw, 11)
    const nowMs = 1_750_000_000_000
    const continuity = createContinuityStore(shim)
    const privateStore = createPrivateStore(shim)
    const runner = createBootstrapRunner({
      scope: { id: SCOPE, hostProjectId: 'p', canonicalRoot: canonical, directory: canonical },
      continuity,
      memory: () => scopedMemory(shim)(SCOPE),
      privateStore,
      listSessions: async () => ({
        data: [{ id: 's-1', location: { directory: canonical }, time: { updated: nowMs - 100 } }],
        cursor: { next: null },
      }),
      getSessionContext: async () => [],
      extractSessionCommands: () => [{ command: 'pnpm vitest', kind: 'shell', sourceKey: 's-1:1', taskKey: 's-1' }],
      isBusy: () => false,
      now: () => nowMs,
    })
    runner.startImport('recent')
    const result = await runner.runBatch()
    assert.equal(result.importedInBatch >= 1, true)
    const metas = raw.prepare('SELECT epistemic_class FROM memory_meta WHERE scope=?').all(SCOPE)
    assert.ok(metas.length > 0)
    assert.ok(metas.every((row) => row.epistemic_class === 'imported'))
    const claims = raw.prepare('SELECT status, epistemic_class FROM memory_claims WHERE scope=?').all(SCOPE)
    assert.ok(claims.length > 0)
    assert.ok(claims.every((row) => row.status === 'suspect' && row.epistemic_class === 'imported'))
  } finally {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
