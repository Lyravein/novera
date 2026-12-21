import assert from 'node:assert/strict'
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { exportScopeToZip, stageRestoreArchive } from '../../dist/backup/archive.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { createApprovalService } from '../../dist/privacy/approvals.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import {
  getLastPurgeAt,
  listOutdatedArtifacts,
  normalizeBodyHash,
  purgeByFactId,
  setLastPurgeAt,
} from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

function createEnv(prefix) {
  const dataDir = mkdtempSync(join(tmpdir(), prefix))
  const backupsDir = join(dataDir, 'backups')
  mkdirSync(backupsDir, { recursive: true })
  const raw = new DatabaseSync(join(dataDir, 'novera.db'))
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...params) => stmt.get(...params), all: (...params) => stmt.all(...params) }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  for (const sql of MIGRATIONS) db.exec(sql)
  const scope = '11111111-1111-4111-8111-111111111111'
  const privateStore = createPrivateStore(shim)
  const grants = createGrantStore(shim)
  const backupStore = createBackupStore(shim, {
    backupsDir: () => backupsDir,
    preRestoreSnapshot: () => 'novera.db.pre-restore.test.db',
  })
  return {
    dataDir,
    backupsDir,
    raw,
    shim,
    db,
    scope,
    privateStore,
    grants,
    backupStore,
    cleanup() {
      try { raw.close() } catch {}
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('restore_exclusions blocks purged content on restore while explicit remember still succeeds', () => {
  const env = createEnv('novera-rest-excl-')
  try {
    const secretBody = 'Purged preference text for restore exclusion'
    const mem = env.privateStore.remember(env.scope, { kind: 'preference', body: secretBody }, 1000)
    const exported = exportScopeToZip(env.backupStore, env.scope, 'project', 1000)
    const zipPath = join(env.backupsDir, exported.archiveName)
    assert.equal(existsSync(zipPath), true)

    purgeByFactId({ db: env.db, privateStore: env.privateStore }, env.scope, mem.fact, 20_000)

    const row = env.db.query(
      'SELECT fact FROM restore_exclusions WHERE scope=? AND content_sha256=?',
    ).get(env.scope, normalizeBodyHash(secretBody))
    assert.ok(row)
    assert.equal(getLastPurgeAt(env.db), 20_000)

    const staged = stageRestoreArchive(env.backupStore, env.scope, exported.archiveName, 'merge')
    assert.equal(staged.ok, true)
    if (staged.ok) {
      assert.equal(staged.staged.summaryCounts.skippedExcluded, 1)
      assert.equal(staged.staged.summaryCounts.toImport, 0)
    }
    const restored = env.backupStore.applyRestore({
      scope: env.scope,
      mode: 'merge',
      records: staged.ok ? staged.staged.records : [],
    })
    assert.equal(restored.skippedExcluded, 1)
    assert.equal(restored.imported, 0)

    // Content hash exclusion applies even if the archive record carries a different fact id.
    const forged = env.backupStore.applyRestore({
      scope: env.scope,
      mode: 'merge',
      records: staged.ok
        ? staged.staged.records.map((rec) => ({ ...rec, fact: 'mem:rotated-fact-id' }))
        : [],
    })
    assert.equal(forged.skippedExcluded, 1)
    assert.equal(forged.imported, 0)

    // Explicit remember is never blocked by restore_exclusions.
    const reAdded = env.privateStore.remember(env.scope, { kind: 'preference', body: secretBody }, 30_000)
    assert.equal(reAdded.body, secretBody)
    assert.equal(env.privateStore.getByFact(env.scope, reAdded.fact)?.body, secretBody)
  } finally {
    env.cleanup()
  }
})

test('listOutdatedArtifacts flags old snapshots and backups without following symlinks, Doctor shows them, and consent deletes them', () => {
  const env = createEnv('novera-artifacts-')
  try {
    const oldTime = new Date(10_000)
    const newTime = new Date(30_000)
    const oldSnap = join(env.dataDir, 'novera.db.v7.old.db')
    const newSnap = join(env.dataDir, 'novera.db.v8.new.db')
    const oldZip = join(env.backupsDir, 'old.zip')
    const newZip = join(env.backupsDir, 'new.zip')
    for (const file of [oldSnap, newSnap, oldZip, newZip]) {
      writeFileSync(file, 'not-a-real-archive-or-db', { mode: 0o600 })
    }
    for (const file of [oldSnap, oldZip]) utimesSync(file, oldTime, oldTime)
    for (const file of [newSnap, newZip]) utimesSync(file, newTime, newTime)

    const linkSnap = join(env.dataDir, 'novera.db.pre-restore.link.db')
    symlinkSync(oldSnap, linkSnap)
    lutimesSync(linkSnap, oldTime, oldTime)

    const preDir = join(env.dataDir, 'pre-home')
    mkdirSync(preDir)
    const preSnap = join(preDir, 'novera.db.pre-restore.old.db')
    writeFileSync(preSnap, 'old-pre-restore', { mode: 0o600 })
    utimesSync(preSnap, oldTime, oldTime)
    assert.equal(listOutdatedArtifacts(preDir, 20_000).length, 1)
    assert.equal(listOutdatedArtifacts(preDir, 20_000)[0].kind, 'snapshot')

    const linkHome = join(env.dataDir, 'link-home')
    const externalBackups = join(env.dataDir, 'external-backups')
    mkdirSync(linkHome)
    mkdirSync(externalBackups)
    const externalZip = join(externalBackups, 'linked.zip')
    writeFileSync(externalZip, 'linked', { mode: 0o600 })
    utimesSync(externalZip, oldTime, oldTime)
    symlinkSync(externalBackups, join(linkHome, 'backups'), 'dir')
    assert.equal(listOutdatedArtifacts(linkHome, 20_000).length, 0)

    const outdated = listOutdatedArtifacts(env.dataDir, 20_000)
    assert.equal(outdated.length, 2)
    assert.ok(outdated.some((item) => item.kind === 'snapshot' && item.name === 'novera.db.v7.old.db'))
    assert.ok(outdated.some((item) => item.kind === 'backup' && item.name === 'old.zip'))

    const doctorLine = formatDoctorSummary({
      finding: 'ok',
      controls: 'local-only',
      outdatedArtifactsCount: outdated.length,
    })
    assert.ok(doctorLine.includes('outdated artifacts (2)'))
    assert.equal(formatDoctorSummary({
      finding: 'ok',
      controls: 'local-only',
      outdatedArtifactsCount: 0,
    }).includes('outdated artifacts'), false)
    assert.equal(formatDoctorSummary({
      finding: 'ok',
      controls: 'local-only',
    }).includes('outdated artifacts'), false)

    setLastPurgeAt(env.db, 20_000)
    const approvals = createApprovalService({
      privateStore: env.privateStore,
      grants: env.grants,
      backup: env.backupStore,
      dataDir: env.dataDir,
    })
    approvals.registerChannel('ch-artifacts')
    const viewer = { viewerId: 'owner', channelId: 'ch-artifacts', transport: 'simulated' }
    const prev = approvals.preview(viewer, env.scope, { type: 'purge.artifacts', scopeKind: 'project' })
    assert.equal(prev.ok, true)
    if (prev.ok) {
      assert.ok(prev.data.consequences.includes('novera.db.v7.old.db'))
      assert.ok(prev.data.consequences.includes('backups/old.zip'))
      assert.equal(JSON.stringify(prev.data).includes(env.dataDir), false)
      const committed = approvals.commit(viewer, env.scope, {
        planId: prev.data.planId,
        planHash: prev.data.planHash,
      })
      assert.equal(committed.ok, true)
      if (committed.ok) {
        assert.equal(committed.data.purgedArtifacts.count, 2)
        assert.deepEqual(
          [...committed.data.purgedArtifacts.deleted].sort(),
          ['backups/old.zip', 'novera.db.v7.old.db'],
        )
      }
    }
    assert.equal(existsSync(oldSnap), false)
    assert.equal(existsSync(oldZip), false)
    assert.equal(existsSync(newSnap), true)
    assert.equal(existsSync(newZip), true)
  } finally {
    env.cleanup()
  }
})

test('purge.content preview and commit via approvals require a non-empty query and purge matching memories', () => {
  const env = createEnv('novera-purge-content-')
  try {
    const target = env.privateStore.remember(
      env.scope,
      { kind: 'note', body: 'Canary content purge token for approvals' },
      1000,
    )
    const keep = env.privateStore.remember(
      env.scope,
      { kind: 'note', body: 'Unrelated note that stays' },
      2000,
    )
    const approvals = createApprovalService({
      privateStore: env.privateStore,
      grants: env.grants,
      db: env.db,
    })
    approvals.registerChannel('ch-content')
    const viewer = { viewerId: 'owner', channelId: 'ch-content', transport: 'simulated' }

    const empty = approvals.preview(viewer, env.scope, {
      type: 'purge.content',
      scopeKind: 'project',
      query: '   ',
    })
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.equal(empty.code, 'invalid')

    const prev = approvals.preview(viewer, env.scope, {
      type: 'purge.content',
      scopeKind: 'project',
      query: 'canary',
    })
    assert.equal(prev.ok, true)
    if (prev.ok) {
      assert.equal(prev.data.summary.toLowerCase().includes('canary'), false)
      assert.equal(prev.data.consequences.includes('Canary content purge token'), false)
      const committed = approvals.commit(viewer, env.scope, {
        planId: prev.data.planId,
        planHash: prev.data.planHash,
      })
      assert.equal(committed.ok, true)
      if (committed.ok) {
        assert.equal(committed.data.purgedContent.deletedMemories, 1)
      }
    }
    assert.equal(env.privateStore.getByFact(env.scope, target.fact), undefined)
    assert.equal(env.privateStore.getByFact(env.scope, keep.fact)?.body, 'Unrelated note that stays')
  } finally {
    env.cleanup()
  }
})
