import { createAdmissionTraceStore } from '../../dist/storage/admission-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createMetricsBuffer, createMetricsStore } from '../../dist/storage/metrics-store.js'
import { admissionEvent } from './admission-fixture.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createApprovalService } from '../../dist/privacy/approvals.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { listRelinkCandidates, relinkProjectScope } from '../../dist/storage/project-relink.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { resolveProjectScope } from '../../dist/storage/scope.js'

const SCOPE_CURRENT = '11111111-1111-4111-8111-111111111111'
const SCOPE_OLD = '22222222-2222-4222-8222-222222222222'

function openCompatSqlite() {
  const raw = new DatabaseSync(':memory:')
  const wrapStmt = (stmt) => ({
    get: (...args) => stmt.get(...args),
    all: (...args) => stmt.all(...args),
    finalize: () => {},
  })
  const compat = {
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
        } catch (err) {
          raw.exec('ROLLBACK')
          throw err
        }
      }
      runner.immediate = runner
      return runner
    },
    close: () => raw.close(),
  }
  return compat
}

test('approval service previews and commits project.relink with reloadSkills flag', () => {
  let scopeRev = '0:0:0:0'
  let relinkInput
  const svc = createApprovalService({
    privateStore: {
      scopeRevision: () => scopeRev,
      list: () => ({ items: [], total: 0 }),
      search: () => [],
      getByFact: () => undefined,
      remember: () => { throw new Error('unused') },
      edit: () => undefined,
      forget: () => false,
      runImmediate: (fn) => fn(),
    },
    grants: {
      policyRevision: () => 0,
      listActive: () => [],
      get: () => undefined,
      create: () => { throw new Error('unused') },
      revoke: () => false,
    },
    worktree: '/tmp/new-proj',
    listProjects: () => [
      {
        id: SCOPE_OLD,
        hostProjectId: 'host-1',
        canonicalRoot: '/tmp/old-proj',
        directory: '/tmp/old-proj',
        createdAt: 1000,
        existsOnDisk: false,
        memoryCount: 2,
        procedureCount: 1,
        skillCount: 1,
      },
    ],
    relinkScope: (input) => {
      relinkInput = input
      return {
        sourceScopeId: input.fromScopeId,
        mode: 'move',
        migratedMemories: 2,
        migratedProcedures: 1,
        migratedSkills: 1,
        migratedCheckpoints: 1,
        removedOrphanProject: true,
      }
    },
  })

  const viewer = { viewerId: 'u1', channelId: 'ch1', transport: 'local-owner-ipc' }
  svc.registerChannel('ch1')

  const listRes = svc.readProjects(viewer, SCOPE_CURRENT)
  assert.equal(listRes.ok, true)
  if (listRes.ok) {
    assert.equal(listRes.data.projects.length, 1)
    assert.equal(listRes.data.projects[0].id, SCOPE_OLD)
  }

  const prev = svc.preview(viewer, SCOPE_CURRENT, {
    type: 'project.relink',
    scopeKind: 'project',
    sourceScopeId: SCOPE_OLD,
  })
  assert.equal(prev.ok, true)
  if (!prev.ok) return
  assert.ok(prev.data.summary.startsWith('Move 2 memories'))

  const committed = svc.commit(viewer, SCOPE_CURRENT, {
    planId: prev.data.planId,
    planHash: prev.data.planHash,
  })
  assert.equal(committed.ok, true)
  if (committed.ok) {
    assert.equal(committed.data.reloadSkills, true)
    assert.equal(committed.data.relink?.migratedMemories, 2)
  }
  assert.equal(relinkInput.fromScopeId, SCOPE_OLD)
  assert.equal(relinkInput.toScopeId, SCOPE_CURRENT)
  assert.equal(relinkInput.toWorktree, '/tmp/new-proj')

  // Stale revision check rejects commit after scope mutation.
  const prev2 = svc.preview(viewer, SCOPE_CURRENT, {
    type: 'project.relink',
    scopeKind: 'project',
    sourceScopeId: SCOPE_OLD,
  })
  assert.equal(prev2.ok, true)
  if (!prev2.ok) return
  scopeRev = '1:1:1:0'
  const staleRes = svc.commit(viewer, SCOPE_CURRENT, {
    planId: prev2.data.planId,
    planHash: prev2.data.planHash,
  })
  assert.deepEqual(staleRes, { ok: false, code: 'stale' })
})

test('listRelinkCandidates and relinkProjectScope handle move, copy, FTS, and grant isolation in SQLite', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-relink-'))
  const db = openCompatSqlite()
  try {
    const movedDir = mkdtempSync(join(root, 'moved-'))
    const existingDir = mkdtempSync(join(root, 'worktree-'))
    const newDir = mkdtempSync(join(root, 'current-'))

    db.exec('PRAGMA foreign_keys=ON')
    for (const sql of MIGRATIONS) db.exec(sql)

    const movedScope = resolveProjectScope(db, { directory: movedDir, project: { id: 'p1', canonical: movedDir } })
    const existingScope = resolveProjectScope(db, { directory: existingDir, project: { id: 'p1', canonical: existingDir } })
    const currentScope = resolveProjectScope(db, { directory: newDir, project: { id: 'p1', canonical: newDir } })
    assert.ok(movedScope && existingScope && currentScope)

    const priv = createPrivateStore(db)
    const grants = createGrantStore(db)
    const cont = createContinuityStore(db)

    priv.remember(movedScope.id, { kind: 'note', body: 'Use bun test for fast unit runs' }, 1000)
    grants.create({ scope: movedScope.id, purpose: 'chat', destination: 'rem/m', dataClasses: ['note'], historical: true }, 1000)
    cont.upsertCheckpoint({
      scope: movedScope.id,
      worktree: movedDir,
      sessionId: 's-moved',
      status: 'open',
      goal: 'Carry over task',
      currentState: 'Halfway done',
      completedWork: [],
      decisions: [],
      blockers: [],
      openTasks: [],
      nextSteps: [],
      memoryRefs: [],
    }, 1000)

    priv.remember(existingScope.id, { kind: 'preference', body: 'Prefer strict TypeScript flags' }, 2000)
    cont.upsertCheckpoint({
      scope: existingScope.id,
      worktree: existingDir,
      sessionId: 's-wt',
      status: 'open',
      goal: 'Worktree-only task',
      currentState: 'In progress',
      completedWork: [],
      decisions: [],
      blockers: [],
      openTasks: [],
      nextSteps: [],
      memoryRefs: [],
    }, 2000)

    rmSync(movedDir, { recursive: true, force: true })

    const candidates = listRelinkCandidates(db, currentScope.id)
    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].id, movedScope.id)
    assert.equal(candidates[0].existsOnDisk, false)
    assert.equal(candidates[1].id, existingScope.id)
    assert.equal(candidates[1].existsOnDisk, true)

    const sqlite = wrapBunDatabase(db)
    const admission = createAdmissionTraceStore(sqlite)
    const metrics = createMetricsBuffer(createMetricsStore(sqlite))
    const sample = { scope: movedScope.id, latencyMs: 1, injected: false, estimatedTokens: 0, itemCount: 0 }
    metrics.push(sample)
    assert.equal(metrics.flush(), 1)
    metrics.push(sample)
    for (const { id } of [movedScope, existingScope]) {
      admission.recordBatch([admissionEvent(id, priv.list(id, { limit: 1, offset: 0 }).items[0])])
    }
    const moveRes = relinkProjectScope(db, { fromScopeId: movedScope.id, toScopeId: currentScope.id, toWorktree: newDir })
    assert.ok(moveRes)
    assert.equal(moveRes.mode, 'move')
    assert.equal(metrics.flush(), 0)
    assert.equal(db.query('SELECT count(*) AS n FROM retrieval_metrics').get().n, 0)
    assert.deepEqual(admission.listRecent(movedScope.id), [])
    assert.deepEqual(admission.listRecent(currentScope.id), [])
    assert.equal(moveRes.migratedMemories, 1)
    assert.equal(moveRes.migratedCheckpoints, 1)
    assert.equal(moveRes.removedOrphanProject, true)
    assert.equal(priv.search(currentScope.id, 'bun', { limit: 5 }).length, 1)
    assert.equal(grants.listActive(currentScope.id).length, 0)
    assert.equal(cont.listCheckpoints(currentScope.id, newDir).length, 1)

    const copyRes = relinkProjectScope(db, { fromScopeId: existingScope.id, toScopeId: currentScope.id, toWorktree: newDir })
    assert.ok(copyRes)
    assert.equal(copyRes.mode, 'copy')
    assert.equal(admission.listRecent(existingScope.id).length, 1)
    assert.deepEqual(admission.listRecent(currentScope.id), [])
    assert.equal(db.query('SELECT count(*) AS n FROM admission_items').get().n, 1)
    assert.equal(copyRes.migratedMemories, 1)
    assert.equal(copyRes.migratedCheckpoints, 0)
    assert.equal(copyRes.removedOrphanProject, false)
    assert.equal(priv.search(currentScope.id, 'TypeScript', { limit: 5 }).length, 1)
    assert.equal(cont.listCheckpoints(currentScope.id, newDir).length, 1)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
