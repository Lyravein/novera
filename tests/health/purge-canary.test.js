import { createProactiveNoticeBuffer } from '../../dist/retrieval/proactive.js'
import { auxiliaryId } from '../../dist/storage/admission-types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readZip } from '../../dist/backup/zip.js'
import { stageRestoreArchive } from '../../dist/backup/archive.js'
import { configureOperationalLog, resetOperationalLogForTests } from '../../dist/diagnostics/logger.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { createApprovalService } from '../../dist/privacy/approvals.js'
import { createServerApprovals } from '../../dist/privacy/server-approvals.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import {
  getLastPurgeAt, isWalTruncatePending, listOutdatedArtifacts, purgeByContentScan, tryTruncateWal,
} from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { admissionEvent } from './admission-fixture.js'
import { createAdmissionTraceStore } from '../../dist/storage/admission-store.js'
import { createSessionPurge } from '../../dist/storage/purge.js'
import { seedSurfaces } from './purge-canary-surfaces.js'

const tag = (name) => 'SYNTH_CANARY_ALPHA1B_' + name
const remember = (body) => ({ type: 'remember', kind: 'note', body })
const forget = (fact) => ({ type: 'forget', fact })
const scan = (query) => ({ type: 'purge.content', query })

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'novera-canary-'))
  const dir = join(root, 'data')
  const file = join(dir, 'novera.db')
  const backups = join(dir, 'backups')
  const skillsRoot = join(dir, 'skills')
  const logDir = join(dir, 'logs')
  const connections = new Set()
  t.after(() => {
    resetOperationalLogForTests()
    for (const connection of connections) connection.close()
    rmSync(root, { recursive: true, force: true })
  })
  for (const path of [dir, backups, skillsRoot, logDir]) mkdirSync(path, { mode: 0o700 })
  configureOperationalLog({ logDir, version: 'test' })
  function connect() {
    const connection = new DatabaseSync(file)
    connections.add(connection)
    connection.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
    return connection
  }
  let raw = connect()
  for (const [index, sql] of MIGRATIONS.entries()) {
    raw.exec(sql)
    raw.prepare('INSERT INTO novera_migrations VALUES (?, unixepoch())').run(index + 1)
    raw.exec('PRAGMA user_version=' + (index + 1))
  }
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length)
  const scope = randomUUID()
  const other = randomUUID()
  let depth = 0
  let abortCommit = false
  const shim = {
    query: (sql) => raw.prepare(sql),
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => ({
      immediate(...args) {
        const nested = depth > 0
        const point = 'nested' + depth
        raw.exec(nested ? 'SAVEPOINT ' + point : 'BEGIN IMMEDIATE')
        depth++
        try {
          const result = fn(...args)
          if (!nested && abortCommit) throw new Error('Injected outer commit failure')
          raw.exec(nested ? 'RELEASE ' + point : 'COMMIT')
          return result
        } catch (error) {
          raw.exec(nested ? 'ROLLBACK TO ' + point + '; RELEASE ' + point : 'ROLLBACK')
          throw error
        } finally {
          depth--
        }
      },
    }),
  }
  function snapshot() {
    const path = join(dir, 'novera.db.pre-restore.' + randomUUID() + '.db')
    const reader = new DatabaseSync(file)
    try {
      reader.prepare('VACUUM INTO ?').run(path)
      chmodSync(path, 0o600)
      return path
    } finally {
      reader.close()
    }
  }
  const storage = {
    db: wrapBunDatabase(shim), privateStore: createPrivateStore(shim), grants: createGrantStore(shim),
    learning: createLearningStore(shim), continuity: createContinuityStore(shim), skills: createSkillStore(shim),
    skillsRootDir: () => skillsRoot,
    backupStore: createBackupStore(shim, { backupsDir: () => backups, preRestoreSnapshot: snapshot }),
  }
  const mutations = []
  const approvals = createServerApprovals(storage, { dataDir: dir, worktree: dir, onScopeMutated: id => mutations.push(id) })
  const viewer = { viewerId: 'owner', channelId: randomUUID(), transport: 'local-owner-ipc' }
  approvals.registerChannel(viewer.channelId)
  function preview(action, project = scope) {
    const result = approvals.preview(viewer, project, { ...action, scopeKind: 'project' })
    assert.ok(result.ok, action.type + ' preview')
    const { planId, planHash } = result.data
    return { ...result.data, commit: () => approvals.commit(viewer, project, { planId, planHash }) }
  }
  function approve(action, project = scope) {
    const { commit } = preview(action, project)
    const result = commit()
    assert.ok(result.ok, action.type + ' commit')
    assert.equal(commit().ok, false, action.type + ' replay')
    return result.data
  }
  function reopen() {
    for (const connection of connections) connection.close()
    connections.clear()
    raw = connect()
    return raw
  }
  function rollback(action) {
    const { commit } = preview(action)
    abortCommit = true
    try {
      assert.equal(commit().ok, false)
    } finally {
      abortCommit = false
    }
  }
  return { ...storage, root, dir, file, backups, skillsRoot, logDir, scope, other, get raw() { return raw }, shim,
    approve, preview, rollback, snapshot, connect, reopen, mutations }
}

test('owner approval defers disk cleanup until commit and rejects stale and replayed plans', async (t) => {
  const env = fixture(t)
  const { approve, preview, db, raw, scope, logDir } = env
  const marker = tag('derivedcanary')
  const verify = await seedSurfaces(env, marker)
  const logs = ['novera-ops.jsonl', 'novera-ops.1.jsonl'].map((name) => join(logDir, name))
  for (const [index, path] of logs.entries()) {
    const lines = [{ event: marker + '_log' + index }, { event: 'preserved' }]
    writeFileSync(path, lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 })
  }
  const action = scan(marker)
  const stale = preview(action)
  const { item } = approve(remember(marker))
  assert.deepEqual(stale.commit(), { ok: false, code: 'stale' })
  verify(raw, false)
  assertPlanted(env, marker)
  env.rollback(action)
  assert.deepEqual(env.mutations, [])
  verify(raw, false)
  assert.ok(env.privateStore.getByFact(scope, item.fact))
  assert.equal(getLastPurgeAt(db), 0)
  for (const path of logs) assert.ok(readFileSync(path).includes(marker), 'Log retained')
  const { purgedContent, reloadSkills } = approve(action)
  assert.deepEqual(env.mutations, [scope])
  assert.equal(reloadSkills, true, 'Refresh published skills after deletion')
  assert.equal(purgedContent.walPending, false)
  assert.equal(purgedContent.scrubbedLogLines, 2)
  for (const path of logs) assert.ok(readFileSync(path).includes('preserved'), 'Log control')
  assert.equal(purgedContent.deletedJobs, 1)
  assert.equal(purgedContent.deletedEpisodes, 1)
  assert.equal(purgedContent.invalidatedProcedures, 1)
  assert.equal(purgedContent.deletedCheckpoints, 1)
  assert.equal(purgedContent.removedSkills, 2)
  assertClean(env, marker, verify)
})

function contains(bytes, marker) {
  return bytes.includes(marker) || bytes.includes(marker.toLowerCase())
}

function tableContains(raw, table, marker) {
  return raw.prepare('SELECT * FROM "' + table + '"').all().some((row) =>
    Object.values(row).some((value) => (typeof value === 'string' || value instanceof Uint8Array) &&
      contains(Buffer.from(value), marker)))
}

function matches(raw, marker) {
  return raw.prepare('SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH ?').get('"' + marker + '"').n
}

function indexedTerm(raw, term) {
  raw.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.terms USING fts5vocab(main, memory_fts, 'row')")
  return Boolean(raw.prepare('SELECT 1 FROM temp.terms WHERE term=?').get(term.toLowerCase()))
}

function assertPlanted({ raw, file }, marker) {
  assert.ok(tableContains(raw, 'memories', marker), 'Memory precondition')
  assert.ok(tableContains(raw, 'memory_fts_content', marker), 'FTS content precondition')
  assert.ok(tableContains(raw, 'memory_fts_data', marker.split('_').at(-1)), 'FTS term precondition')
  assert.ok(indexedTerm(raw, marker.split('_').at(-1)), 'FTS vocabulary precondition')
  assert.equal(matches(raw, marker), 1)
  assert.ok(contains(readFileSync(file + '-wal'), marker), 'WAL precondition')
  raw.exec('PRAGMA wal_checkpoint(PASSIVE)')
  assert.ok(contains(readFileSync(file), marker), 'Database precondition')
}

function scanFiles(root, markers, surface) {
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    for (const child of readdirSync(root)) scanFiles(join(root, child), markers, surface)
  } else if (stat.isFile()) {
    const bytes = readFileSync(root)
    const contents = root.endsWith('.zip') ? readZip(bytes).values() : [bytes]
    for (const content of contents) {
      for (const marker of markers) assert.equal(contains(content, marker), false, surface)
    }
  }
}

function assertClean(env, marker, verify, { archives = false, extra = [] } = {}) {
  const markers = [marker, marker.split('_').at(-1), ...extra]
  const check = (raw) => {
    assert.equal(isWalTruncatePending(env.db), false, 'WAL cleanup still pending')
    const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    for (const { name } of tables) {
      for (const term of markers) assert.equal(tableContains(raw, name, term), false, name)
    }
    for (const term of markers) {
      assert.equal(matches(raw, term), 0, 'FTS search')
      assert.equal(indexedTerm(raw, term), false, 'FTS vocabulary')
    }
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
    verify(raw)
  }
  check(env.raw)
  for (const suffix of ['', '-wal']) scanFiles(env.file + suffix, markers, 'Database' + suffix)
  scanFiles(env.skillsRoot, markers, 'Skills')
  scanFiles(env.logDir, markers, 'Logs')
  if (archives) scanFiles(env.dir, markers, 'Managed files')
  check(env.reopen())
}

test('default edit removes old bytes without a later purge', (t) => {
  const env = fixture(t)
  const marker = tag('redactcanary')
  const { item } = env.approve(remember(marker))
  assertPlanted(env, marker)
  const admission = createAdmissionTraceStore(env.db)
  admission.recordBatch([admissionEvent(env.scope, item)])
  const body = 'Redacted project note'
  env.approve({ type: 'edit', fact: item.fact, body })
  assert.deepEqual(admission.listRecent(env.scope), [])
  assertClean(env, marker, (raw) => {
    const rows = raw.prepare('SELECT * FROM memories WHERE fact=?').all(item.fact)
    assert.equal(rows.length, 1)
    assert.ok(rows[0].body === body && rows[0].active === 1 && rows[0].revision === 2)
  })
})

test('content scan removes the entire fact when only an inactive revision matches', (t) => {
  const env = fixture(t)
  const { approve, scope, other, privateStore, raw } = env
  const marker = tag('inactivecanary')
  const { item } = approve(remember(marker))
  assertPlanted(env, marker)
  privateStore.runImmediate(() => privateStore.edit(scope, item.fact, 'Revised note', Date.now(), { redactPrevious: false }))
  assert.equal(raw.prepare('SELECT active FROM memories WHERE body=?').get(marker).active, 0)
  const admission = createAdmissionTraceStore(env.db)
  admission.recordBatch([admissionEvent(scope, item), admissionEvent(scope, privateStore.getByFact(scope, item.fact))])
  const local = approve(remember('Preserved local note')).item
  const foreign = approve(remember('Preserved foreign note'), other).item
  const { purgedContent } = approve(scan(marker))
  assert.equal(purgedContent.deletedMemories, 1)
  assert.equal(purgedContent.recordedTombstones, 2)
  assert.deepEqual(admission.listRecent(scope), [])
  assert.equal(purgedContent.walPending, false)
  assertClean(env, marker, (connection) => {
    assert.equal(connection.prepare('SELECT count(*) AS n FROM memories WHERE fact=?').get(item.fact).n, 0)
    for (const keep of [local, foreign]) assert.ok(privateStore.getByFact(keep.scope, keep.fact)?.body === keep.body)
  })
})

test('content purge removes memory metadata only together with its parent memory', (t) => {
  const env = fixture(t)
  const { approve, scope, raw, privateStore } = env
  const pref = privateStore.remember(scope, { kind: 'preference', body: 'Unrelated local body' })
  assert.equal(raw.prepare('SELECT count(*) AS n FROM memory_meta WHERE scope=? AND fact=?').get(scope, pref.fact).n, 1)
  approve(scan('preference'))
  const kept = privateStore.getByFact(scope, pref.fact)
  assert.equal(kept?.body, pref.body)
  assert.equal(kept?.kind, 'preference')
  assert.equal(kept?.origin, 'explicit-user')
  assert.equal(raw.prepare('SELECT count(*) AS n FROM memory_meta WHERE scope=? AND fact=?').get(scope, pref.fact).n, 1)
})

test('forget removes verified evidence and orphan observations while preserving unrelated sources', (t) => {
  const env = fixture(t)
  const { approve, scope, shim, raw } = env
  const memory = scopedMemory(shim)(scope)
  function observe(facts) {
    const source = randomUUID()
    const task = randomUUID()
    const apply = memory.prepare({ origin: 'verified-project', owner: scope, source, task, revision: 1, facts })
    assert.equal(apply(), true)
    return { source, task }
  }
  const target = observe({ runner: 'vitest' })
  const control = observe({ manager: 'pnpm' })
  const count = (connection, table, source) => connection.prepare(
    'SELECT count(*) AS n FROM ' + table + ' WHERE scope=? AND source=?',
  ).get(scope, source).n
  for (const table of ['evidence', 'observations']) assert.equal(count(raw, table, target.source), 1)
  assert.ok(tableContains(raw, 'observations', target.task))
  assertPlanted(env, 'vitest')
  assert.ok(approve(forget('runner')).forgotten)
  assertClean(env, 'vitest', (connection) => {
    for (const table of ['evidence', 'observations']) {
      assert.equal(count(connection, table, target.source), 0)
      assert.equal(count(connection, table, control.source), 1)
    }
    assert.equal(count(connection, 'exclusions', target.source), 1)
    assert.equal(matches(connection, 'pnpm'), 1)
  }, { extra: [target.task] })
})

test('a busy reader keeps Doctor pending until a successful WAL retry', (t) => {
  const env = fixture(t)
  const marker = tag('busycanary')
  env.approve(remember(marker))
  assertPlanted(env, marker)
  const reader = env.connect()
  reader.exec('BEGIN')
  assert.equal(matches(reader, marker), 1)
  const doctor = () => formatDoctorSummary({ finding: 'ok', controls: 'local-only', walPending: isWalTruncatePending(env.db) })
  const { purgedContent } = env.approve(scan(marker))
  assert.equal(purgedContent.walPending, true)
  assert.match(doctor(), /WAL cleanup pending/)
  assert.equal(matches(reader, marker), 1)
  assert.equal(matches(env.raw, marker), 0)
  reader.exec('COMMIT')
  assert.match(doctor(), /WAL cleanup pending/)
  assert.equal(tryTruncateWal(env.db).walPending, false)
  assert.doesNotMatch(doctor(), /WAL cleanup pending/)
  assertClean(env, marker, (raw) => assert.equal(matches(raw, marker), 0))
})

test('approved forget blocks old ZIP merges by fact and normalized body, but permits explicit re-entry', (t) => {
  const env = fixture(t)
  const { approve, preview, scope, root, dir, db, backupStore, backups, snapshot, privateStore } = env
  const marker = tag('zipcanary')
  const body = 'Project note ' + marker
  const { item } = approve(remember(body))
  assertPlanted(env, marker)
  const { archiveName } = approve({ type: 'backup.export' }).backup
  const zip = join(backups, archiveName)
  const saved = join(root, archiveName)
  copyFileSync(zip, saved)
  const old = [zip, snapshot()]
  for (const path of old) {
    const bytes = readFileSync(path)
    const data = path === zip ? readZip(bytes).get('memory/memories.jsonl') : bytes
    assert.ok(contains(data, marker), 'Old artifact precondition')
    utimesSync(path, 1, 1)
  }
  const revised = tag('revisedcanary')
  privateStore.runImmediate(() => privateStore.edit(scope, item.fact, revised, Date.now(), { redactPrevious: false }))
  assert.equal(env.raw.prepare('SELECT count(*) AS n FROM memories WHERE fact=?').get(item.fact).n, 2)
  assertPlanted(env, revised)
  const stale = preview(forget(item.fact))
  const control = approve(remember('Local archive control')).item
  assert.deepEqual(stale.commit(), { ok: false, code: 'stale' })
  assert.ok(privateStore.getByFact(scope, item.fact))
  assert.equal(getLastPurgeAt(db), 0)
  assert.ok(approve(forget(item.fact)).forgotten)
  const verify = (raw) => {
    assert.equal(raw.prepare('SELECT count(*) AS n FROM memories WHERE fact=?').get(item.fact).n, 0)
    assert.equal(raw.prepare('SELECT count(*) AS n FROM restore_exclusions WHERE fact=?').get(item.fact).n, 2)
    assert.ok(privateStore.getByFact(scope, control.fact)?.body === control.body)
  }
  const extra = [revised, 'revisedcanary']
  assertClean(env, marker, verify, { extra })
  const cutoff = getLastPurgeAt(db)
  assert.ok(cutoff > 1000)
  const newer = [join(backups, approve({ type: 'backup.export' }).backup.archiveName), snapshot()]
  for (const path of newer) utimesSync(path, cutoff / 1000 + 10, cutoff / 1000 + 10)
  const outdated = () => listOutdatedArtifacts(dir, cutoff)
  assert.deepEqual(outdated().map((entry) => entry.kind), ['backup', 'snapshot'])
  assert.match(formatDoctorSummary({ finding: 'ok', controls: 'local-only', outdatedArtifactsCount: outdated().length }),
    /outdated artifacts \(2\)/)
  const artifacts = { type: 'purge.artifacts' }
  const plan = preview(artifacts)
  assert.ok(plan.consequences.includes(archiveName))
  assert.ok(old.every(existsSync))
  env.rollback(artifacts)
  assert.ok(old.every(existsSync))
  const result = plan.commit()
  assert.ok(result.ok)
  assert.equal(result.data.purgedArtifacts.count, 2)
  assert.equal(plan.commit().ok, false)
  assert.ok(!old.some(existsSync) && newer.every(existsSync))
  assert.deepEqual(outdated(), [])

  // A separate installation produces a valid archive with the same normalized text under a new ID.
  const alternate = fixture(t)
  const changed = alternate.approve(remember('Project    note ' + marker)).item
  assert.notEqual(changed.fact, item.fact)
  assert.notEqual(changed.body, item.body)
  const changedName = alternate.approve({ type: 'backup.export' }).backup.archiveName
  for (const [name, source] of [[archiveName, saved], [changedName, join(alternate.backups, changedName)]]) {
    const path = join(backups, name)
    copyFileSync(source, path)
    const stage = stageRestoreArchive(backupStore, scope, name, 'merge')
    assert.ok(stage.ok)
    assert.equal(stage.staged.summaryCounts.skippedExcluded, 1)
    assert.equal(stage.staged.summaryCounts.toImport, 0)
    const action = { type: 'backup.restore', archiveName: name, mode: 'merge' }
    assert.match(preview(action).consequences, /skips 1 excluded/)
    const { restored } = approve(action)
    assert.equal(restored.skippedExcluded, 1)
    assert.equal(restored.imported, 0)
    assert.equal(privateStore.list(scope, { limit: 10, offset: 0 }).total, 1)
    unlinkSync(path)
    assertClean(env, marker, verify, { extra, archives: true })
  }
  const fresh = approve(remember(body)).item
  assert.ok(privateStore.getByFact(scope, fresh.fact)?.body === body)
  assert.equal(matches(env.raw, marker), 1)
})

test('approval invalidates only after commit even when disk cleanup fails', (t) => {
  const env = fixture(t)
  const marker = tag('approvalcleanup')
  const { item } = env.approve(remember(marker))
  const events = []
  const approvals = createApprovalService({
    ...env, worktree: env.dir,
    purge: { db: env.db, scrubLogs() { events.push('cleanup'); throw new Error('Injected failure') } },
    onScopeMutated(id) {
      const peer = env.connect()
      const row = peer.prepare('SELECT 1 FROM memories WHERE scope=? AND fact=?').get(id, item.fact)
      if (!row) events.push(id)
    },
  })
  const viewer = { viewerId: 'owner', channelId: randomUUID(), transport: 'local-owner-ipc' }
  approvals.registerChannel(viewer.channelId)
  const plan = approvals.preview(viewer, env.scope, { ...scan(marker), scopeKind: 'project' })
  assert.ok(plan.ok)
  assert.deepEqual(approvals.commit(viewer, env.scope, plan.data), { ok: false, code: 'unavailable' })
  assert.deepEqual(events, [env.scope, 'cleanup'])
})

test('file cleanup failure propagates without skipping the committed WAL cleanup', (t) => {
  const env = fixture(t)
  const marker = tag('failedcleanupcanary')
  env.approve(remember(marker))
  assertPlanted(env, marker)
  const scrubLogs = () => { throw new Error('Injected log failure') }
  assert.throws(() => purgeByContentScan({ db: env.db, scrubLogs }, env.scope, marker), /Injected log failure/)
  assertClean(env, marker, (raw) => assert.equal(matches(raw, marker), 0))
})

test('outdated artifact approval rejects changes to the previewed files and global cutoff', (t) => {
  const env = fixture(t)
  const { approve, preview, snapshot, other } = env
  t.mock.method(Date, 'now', () => 10000)
  const item = approve(remember('Artifact control')).item
  approve(forget(item.fact))
  const old = snapshot()
  utimesSync(old, 1, 1)
  const action = { type: 'purge.artifacts' }
  const first = preview(action)
  const added = snapshot()
  utimesSync(added, 2, 2)
  assert.deepEqual(first.commit(), { ok: false, code: 'stale' })
  const second = preview(action)
  const foreign = approve(remember('Another project note'), other).item
  Date.now.mock.mockImplementation(() => 20000)
  approve(forget(foreign.fact), other)
  assert.deepEqual(second.commit(), { ok: false, code: 'stale' })
  assert.ok([old, added].every(existsSync))
})

function otherWindow(env) {
  const raw = env.connect()
  const db = {
    query: sql => raw.prepare(sql), run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: sql => raw.exec(sql),
    runImmediate(fn) {
      raw.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        raw.exec('COMMIT')
        return result
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { db, admission: createAdmissionTraceStore(db), raw }
}

test('source purge drops pending and persisted events across windows only after commit', (t) => {
  const env = fixture(t)
  const { scope, other, approve } = env
  const marker = tag('admissioncanary')
  const { item } = approve(remember(marker))
  const { db, raw, admission } = otherWindow(env)
  const queue = createAdmissionTraceBuffer(admission)
  const event = admissionEvent(scope, item)
  const control = admissionEvent(other)
  db.runImmediate(() => admission.recordBatch([event, control]))
  queue.push(admissionEvent(scope, item))
  env.rollback(forget(item.fact))
  assert.equal(queue.snapshotPending(scope).length, 1)
  assert.deepEqual(admission.listRecent(scope), [event])
  approve(forget(item.fact))
  assert.deepEqual(queue.snapshotPending(scope), [])
  queue.flush(db.runImmediate)
  assert.deepEqual(admission.listRecent(scope), [])
  assert.deepEqual(admission.listRecent(other), [control])
  assert.equal(tableContains(raw, 'admission_items', item.opaqueId), false)
  assertClean(env, marker, connection => {
    assert.equal(tableContains(connection, 'admission_items', item.opaqueId), false)
  }, { extra: [item.opaqueId, event.id] })
})

test('global forget, replace with identical revision, and trace-only session purge fence old batches', (t) => {
  const env = fixture(t)
  const { scope, other, db, privateStore, backupStore } = env
  const second = otherWindow(env)
  const store = second.admission
  const queue = createAdmissionTraceBuffer(store)
  const global = privateStore.remember('global', { kind: 'note', body: 'Shared note' })
  const local = privateStore.remember(scope, { kind: 'note', body: 'Local note' })
  const control = admissionEvent(scope, local)
  store.recordBatch([control, admissionEvent(scope, global), admissionEvent(other, global)])
  queue.push(admissionEvent(scope, global))
  db.runImmediate(() => privateStore.forget('global', global.fact))
  assert.deepEqual(store.listRecent(scope), [control])
  assert.deepEqual(store.listRecent(other), [])
  assert.deepEqual(queue.snapshotPending(scope), [])
  queue.push(admissionEvent(scope, local))
  const records = backupStore.exportScope(scope).memories
  db.runImmediate(() => backupStore.applyRestore({ scope, mode: 'replace', records }))
  assert.equal(privateStore.getByFact(scope, local.fact).opaqueId, local.opaqueId)
  assert.deepEqual(queue.snapshotPending(scope), [])
  const session = createSessionPurge(db)
  const id = 'trace-session'
  store.recordBatch([admissionEvent(scope, undefined, id)])
  queue.push(admissionEvent(scope, undefined, id))
  assert.equal(session.hasArtifacts(scope, env.dir, id), true)
  assert.equal(session.hasArtifacts(other, env.dir, id), false)
  session.purge(scope, id)
  assert.equal(session.hasArtifacts(scope, env.dir, id), false)
  assert.deepEqual(queue.snapshotPending(scope), [])
  queue.flush(second.db.runImmediate)
  assert.deepEqual(store.listRecent(scope), [])
  assert.equal(JSON.stringify(env.raw.prepare('SELECT * FROM novera_meta').all()).includes(id), false)
})

test('admission storage refuses unscoped, raw, and foreign identifiers, and removes auxiliary references', t => {
  const env = fixture(t)
  const { scope, other, db, raw } = env
  const store = createAdmissionTraceStore(db)
  const event = admissionEvent(scope, { scope, opaqueId: 'm_1234567890' })
  for (const fields of [{ scope: 'global' }, { id: 'text' }, { sessionHash: 'raw' }, { turnId: 'raw' },
    { abstainReason: 'text' }, { items: [{ ...event.items[0], sourceScope: other }] },
    { items: [{ ...event.items[0], opaqueId: 'raw' }] }]) {
    assert.throws(() => db.runImmediate(() => store.recordBatch([{ ...event, ...fields }])))
  }
  assert.deepEqual(store.listRecent(scope), [])
  const marker = tag('auxiliary')
  const id = randomUUID()
  raw.prepare("INSERT INTO skill_companions VALUES(?,?,?,?,?,?,'active',1,1)").run(id, scope, 'test', 'test', marker, '[]')
  const item = { ...event.items[0], surface: 'companion', opaqueId: auxiliaryId(scope, 'companion', id) }
  store.recordBatch([{ ...event, items: [item] }])
  assert.equal(store.listRecent(scope).length, 1)
  purgeByContentScan({ db }, scope, marker)
  assert.deepEqual(store.listRecent(scope), [])
  assertClean(env, marker, () => {}, { extra: [item.opaqueId] })
})

test('content cleanup fences pending-only and persisted notices across two windows, but not after rollback', t => {
  const env = fixture(t)
  const { scope, other, learning } = env
  const second = otherWindow(env)
  const queue = createProactiveNoticeBuffer(createLearningStore(second.db), createAdmissionTraceBuffer(second.admission))
  const task = tag('pendingnotice')
  queue.markSeen(scope, task, 'pending')
  queue.markSeen(other, task, 'foreign')
  env.rollback(scan(task))
  assert.equal(queue.hasSeen(scope, task, 'pending'), true)
  env.approve(scan(task))
  assert.equal(queue.hasSeen(scope, task, 'pending'), false)
  assert.equal(queue.flush(second.db.runImmediate), 1)
  assert.equal(learning.hasProactiveNotice(other, task, 'foreign'), true)
  queue.markSeen(scope, task, 'stored')
  learning.recordProactiveNotice(scope, task, 'stored')
  env.approve(scan(task))
  assert.equal(queue.flush(second.db.runImmediate), 0)
  assert.equal(learning.hasProactiveNotice(scope, task, 'stored'), false)
})

test('session purge fences pending-only notices across windows and leaves other scopes intact', t => {
  const env = fixture(t)
  const { scope, other, learning } = env
  const second = otherWindow(env)
  const queue = createProactiveNoticeBuffer(createLearningStore(second.db), createAdmissionTraceBuffer(second.admission))
  const id = 'session-notice'
  queue.markSeen(scope, id, 'pending')
  queue.markSeen(other, id, 'foreign')
  assert.equal(queue.hasSession(scope, id), true)
  createSessionPurge(env.db).purge(scope, id)
  assert.equal(queue.hasSession(scope, id), false)
  assert.equal(queue.flush(second.db.runImmediate), 1)
  assert.equal(learning.hasProactiveNotice(scope, id, 'pending'), false)
  assert.equal(learning.hasProactiveNotice(other, id, 'foreign'), true)
})
