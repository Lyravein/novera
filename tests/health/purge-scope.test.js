import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  configureOperationalLog,
  logDiagnostic,
  resetOperationalLogForTests,
} from '../../dist/diagnostics/logger.js'
import { commitMemoryAction } from '../../dist/privacy/memory-actions.js'
import {
  publishSkillAtomically,
  removeStagedSkillFiles,
  stageSkillDraft,
} from '../../dist/skills/publisher.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import {
  getLastPurgeAt,
  normalizeBodyHash,
  purgeByContentScan,
  purgeByFactId,
} from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'

const CANARY = 'PURGE_CANARY_99'
const OTHER_SCOPE_CANARY = 'OTHER_SCOPE_CANARY_88'

function scanRawDir(dir, needle) {
  const hits = []
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('novera.db')) continue
    const bytes = readFileSync(join(dir, name))
    if (bytes.includes(needle)) hits.push(name)
  }
  return hits
}

function scanRawFiles(dir, needle) {
  const hits = []
  if (!existsSync(dir)) return hits
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, name))
    if (bytes.includes(needle)) hits.push(name)
  }
  return hits
}

test('purgeByFactId and purgeByContentScan leave zero canary bytes across DB, skills disk, and logs', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-purge-all-'))
  const dbFile = join(root, 'novera.db')
  const skillsRoot = join(root, 'skills')
  const logDir = join(root, 'logs')
  const raw = new DatabaseSync(dbFile)
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p) }
    },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
    for (const sql of MIGRATIONS) db.exec(sql)
    configureOperationalLog({ logDir, version: '0.1.3' })

    const scope = '11111111-1111-4111-8111-111111111111'
    const otherScope = '22222222-2222-4222-8222-222222222222'
    const privateStore = createPrivateStore(shim)
    const continuity = createContinuityStore(shim)
    const learning = createLearningStore(shim)
    const skills = createSkillStore(shim)

    const mem = privateStore.remember(scope, { kind: 'note', body: `${CANARY} memory` }, 1000)
    const mem2 = privateStore.remember(scope, { kind: 'note', body: `${CANARY} second memory` }, 1001)
    const safeMem = privateStore.remember(scope, { kind: 'note', body: 'safe unrelated note' }, 1002)
    const otherMem = privateStore.remember(
      otherScope,
      { kind: 'note', body: `${OTHER_SCOPE_CANARY} memory` },
      1003,
    )

    continuity.upsertCheckpoint({
      scope,
      worktree: '/tmp/wt',
      sessionId: 's1',
      status: 'open',
      goal: `${CANARY} goal`,
      currentState: 'active',
      completedWork: [`${CANARY} checkpoint work`],
      decisions: [],
      blockers: [],
      openTasks: [],
      nextSteps: [],
      memoryRefs: [mem.fact],
    }, 1000)
    continuity.upsertCheckpoint({
      scope: otherScope,
      worktree: '/tmp/wt-other',
      sessionId: 'other',
      status: 'open',
      goal: `${OTHER_SCOPE_CANARY} goal`,
      currentState: 'active',
      completedWork: [],
      decisions: [],
      blockers: [],
      openTasks: [],
      nextSteps: [],
      memoryRefs: [],
    }, 1001)

    learning.recordEpisode({
      scope,
      worktree: '/tmp/wt',
      taskKey: 's1',
      source: 'src-canary',
      category: 'test-run',
      situation: `${CANARY} episode`,
      attempted: 'try purge',
      failureKind: 'test',
      recovery: `${CANARY} recovery`,
      outcome: 'recovered',
      verified: true,
    }, 1000)
    learning.recordEpisode({
      scope: otherScope,
      worktree: '/tmp/wt-other',
      taskKey: 'other',
      source: 'src-other',
      category: 'test-run',
      situation: `${OTHER_SCOPE_CANARY} episode`,
      attempted: 'keep',
      failureKind: 'test',
      recovery: 'keep',
      outcome: 'failed',
      verified: false,
    }, 1001)

    const procCanary = 'proc-canary'
    raw.prepare(
      `INSERT INTO procedures(id, scope, key, category, title, guidance, trigger_terms,
         applicability, status, confidence, verified_tasks, reuse_successes, reuse_failures,
         last_verified_at, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      procCanary, scope, `key-${CANARY}`, 'test', `${CANARY} procedure title`,
      `${CANARY} procedure guidance`, `${CANARY} trigger`, `${CANARY} applicability`,
      'active', 0.7, 1, 0, 0, 1000, 1000, 1000,
    )
    raw.prepare(
      `INSERT INTO procedure_evidence(scope, procedure_id, source, task_key, outcome, created_at)
       VALUES(?,?,?,?,?,?)`,
    ).run(scope, procCanary, 'src-canary', 's1', 'verified', 1000)

    const derivedJobKey = `derived:${scope}`
    learning.enqueueJob({
      scope,
      workKey: derivedJobKey,
      kind: 'reflect',
      payload: JSON.stringify({ source: 'src-canary', taskKey: 's1' }),
      scopeGeneration: 0,
      nowMs: 1000,
    })
    learning.enqueueJob({
      scope,
      workKey: 'canary-job',
      kind: 'reflect',
      payload: JSON.stringify({ note: `${CANARY} job payload` }),
      scopeGeneration: 0,
      nowMs: 1001,
    })
    learning.enqueueJob({
      scope: otherScope,
      workKey: 'other-job',
      kind: 'reflect',
      payload: JSON.stringify({ note: `${OTHER_SCOPE_CANARY} other job` }),
      scopeGeneration: 0,
      nowMs: 1002,
    })

    raw.prepare(
      'INSERT INTO observations(scope, source, task) VALUES(?,?,?)',
    ).run(scope, 'src-canary', 's1')
    raw.prepare(
      'INSERT INTO evidence(scope, source, memory) VALUES(?,?,?)',
    ).run(scope, 'src-canary', mem.id)

    const canarySkillId = 'novera-canary-skill'
    const derivedSkillId = 'novera-derived-skill'
    const skillMarkdown = `---\nname: ${canarySkillId}\ndescription: ${CANARY} skill\n---\n${CANARY} body\n`
    const learnedPath = publishSkillAtomically(skillsRoot, scope, canarySkillId, skillMarkdown)
    const stagedPath = stageSkillDraft(skillsRoot, scope, canarySkillId, 1, skillMarkdown)
    skills.saveSkillVersion({
      scope,
      skillId: canarySkillId,
      name: canarySkillId,
      description: `${CANARY} skill description`,
      triggerText: 'trigger',
      prerequisites: 'none',
      workflow: `${CANARY} workflow`,
      exceptions: 'none',
      verification: 'check',
      positiveExamples: [],
      negativeExamples: [],
      evidenceRefs: [],
      diffSummary: 'initial',
      content: skillMarkdown,
      contentHash: 'a'.repeat(64),
      activate: true,
    }, 1000)

    const derivedMarkdown = '---\nname: novera-derived-skill\ndescription: derived skill\n---\nSafe body\n'
    const derivedLearned = publishSkillAtomically(skillsRoot, scope, derivedSkillId, derivedMarkdown)
    const derivedStaged = stageSkillDraft(skillsRoot, scope, derivedSkillId, 1, derivedMarkdown)
    skills.saveSkillVersion({
      scope,
      skillId: derivedSkillId,
      name: derivedSkillId,
      description: 'derived skill',
      triggerText: 'trigger',
      prerequisites: 'none',
      workflow: 'safe workflow',
      exceptions: 'none',
      verification: 'check',
      positiveExamples: [],
      negativeExamples: [],
      evidenceRefs: ['src-canary'],
      diffSummary: 'derived',
      content: derivedMarkdown,
      contentHash: 'b'.repeat(64),
      activate: true,
    }, 1001)

    logDiagnostic('lifecycle', 'info_keep_me', undefined, { sessionId: 's1' })
    logDiagnostic('lifecycle', `info_${CANARY}`, undefined, { sessionId: 's1' })

    const deps = { db, privateStore, learning, skills, skillsRoot }

    assert.throws(() => purgeByFactId(deps, 'not-a-scope', mem.fact, 2000))

    const res1 = purgeByFactId(deps, scope, mem.fact, 2000)
    assert.equal(res1.deletedMemories, 1)
    assert.equal(res1.recordedTombstones, 1)
    assert.equal(res1.invalidatedProcedures, 1)
    assert.ok(res1.deletedJobs >= 1)
    assert.ok(res1.removedSkills >= 1)
    assert.equal(getLastPurgeAt(db), 2000)
    assert.equal(res1.walPending, false)

    const tombstone = raw.prepare(
      'SELECT content_sha256, fact, purged_at FROM restore_exclusions WHERE scope=? AND fact=?',
    ).get(scope, mem.fact)
    assert.deepEqual({ ...tombstone }, {
      content_sha256: normalizeBodyHash(`${CANARY} memory`),
      fact: mem.fact,
      purged_at: 2000,
    })
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM memories WHERE scope=? AND fact=?').get(scope, mem.fact).c,
      0,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM memories WHERE scope=? AND fact=?').get(scope, mem2.fact).c,
      1,
    )

    const cp1 = raw.prepare('SELECT memory_refs FROM checkpoints WHERE scope=? AND session_id=?').get(scope, 's1')
    assert.deepEqual(JSON.parse(cp1.memory_refs), [])

    const proc1 = raw.prepare('SELECT status FROM procedures WHERE scope=? AND id=?').get(scope, procCanary)
    assert.equal(proc1.status, 'invalidated')
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM procedure_evidence WHERE scope=? AND procedure_id=?').get(scope, procCanary).c,
      0,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM learning_jobs WHERE scope=? AND work_key=?').get(scope, derivedJobKey).c,
      0,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM learning_jobs WHERE scope=? AND work_key=?').get(scope, 'canary-job').c,
      1,
    )
    assert.equal(
      raw.prepare('SELECT status FROM skills WHERE scope=? AND skill_id=?').get(scope, derivedSkillId).status,
      'disabled',
    )
    assert.equal(existsSync(derivedLearned), false)
    assert.equal(existsSync(derivedStaged), false)
    assert.equal(existsSync(learnedPath), true)
    assert.equal(existsSync(stagedPath), true)
    assert.equal(
      raw.prepare('SELECT status FROM skills WHERE scope=? AND skill_id=?').get(scope, canarySkillId).status,
      'active',
    )
    assert.equal(res1.scrubbedLogLines, 0)

    assert.throws(() => purgeByContentScan(deps, scope, '   '))

    const res2 = purgeByContentScan(deps, scope, CANARY, 3000)
    assert.equal(res2.walPending, false)
    assert.ok(res2.deletedMemories >= 1)
    assert.ok(res2.deletedCheckpoints >= 1)
    assert.ok(res2.deletedEpisodes >= 1)
    assert.ok(res2.deletedJobs >= 1)
    assert.ok(res2.invalidatedProcedures >= 1)
    assert.ok(res2.removedSkills >= 1)
    assert.ok(res2.scrubbedLogLines >= 1)
    assert.ok(res2.recordedTombstones >= 1)
    assert.equal(getLastPurgeAt(db), 3000)

    assert.equal(existsSync(learnedPath), false)
    assert.equal(existsSync(stagedPath), false)
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM procedures WHERE scope=? AND id=?').get(scope, procCanary).c,
      0,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM skills WHERE scope=? AND skill_id=?').get(scope, canarySkillId).c,
      0,
    )
    assert.equal(
      raw.prepare(
        `SELECT count(*) AS c FROM skill_versions v
         JOIN skills s ON s.id=v.skill_row_id AND s.scope=v.scope
         WHERE v.scope=? AND s.skill_id=?`,
      ).get(scope, canarySkillId).c,
      0,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM learning_jobs WHERE scope=?').get(scope).c,
      0,
    )

    // Unrelated scope and unrelated same-scope rows remain intact.
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM memories WHERE scope=? AND fact=?').get(scope, safeMem.fact).c,
      1,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM memories WHERE scope=? AND fact=?').get(otherScope, otherMem.fact).c,
      1,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM checkpoints WHERE scope=?').get(otherScope).c,
      1,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM episodes WHERE scope=?').get(otherScope).c,
      1,
    )
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM learning_jobs WHERE scope=?').get(otherScope).c,
      1,
    )

    assert.deepEqual(scanRawDir(root, CANARY), [])
    assert.deepEqual(scanRawFiles(logDir, CANARY), [])
    const logContent = readdirSync(logDir)
      .map((name) => readFileSync(join(logDir, name), 'utf8'))
      .join('\n')
    assert.ok(logContent.includes('info_keep_me'))
  } finally {
    resetOperationalLogForTests()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('removeStagedSkillFiles validates ids, skips non-regular files, and tolerates missing dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-staged-remove-'))
  try {
    const scope = '33333333-3333-4333-8333-333333333333'
    const scopeDir = join(root, 'staging', scope)
    mkdirSync(scopeDir, { recursive: true })
    const skillA = 'novera-stage-a'
    const skillB = 'novera-stage-b'
    writeFileSync(join(scopeDir, `${skillA}-v1.md`), 'one')
    writeFileSync(join(scopeDir, `${skillA}-v2.md`), 'two')
    writeFileSync(join(scopeDir, `${skillB}-v1.md`), 'other')
    writeFileSync(join(scopeDir, `${skillA}-validator-v1.md`), 'collide')
    const outside = join(root, 'outside.md')
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(scopeDir, `${skillA}-v3.md`))
    mkdirSync(join(scopeDir, `${skillA}-v4.md`))

    assert.equal(removeStagedSkillFiles(root, '../escape', skillA), 0)
    assert.equal(removeStagedSkillFiles(root, scope, '../escape'), 0)
    assert.equal(removeStagedSkillFiles(join(root, 'missing'), scope, skillA), 0)

    assert.equal(removeStagedSkillFiles(root, scope, skillA), 2)
    assert.equal(existsSync(join(scopeDir, `${skillA}-v1.md`)), false)
    assert.equal(existsSync(join(scopeDir, `${skillA}-v2.md`)), false)
    assert.equal(existsSync(join(scopeDir, `${skillA}-v3.md`)), true)
    assert.equal(existsSync(outside), true)
    assert.equal(existsSync(join(scopeDir, `${skillA}-v4.md`)), true)
    assert.equal(existsSync(join(scopeDir, `${skillB}-v1.md`)), true)
    assert.equal(existsSync(join(scopeDir, `${skillA}-validator-v1.md`)), true)

    assert.equal(removeStagedSkillFiles(root, scope), 2)
    assert.equal(existsSync(join(scopeDir, `${skillB}-v1.md`)), false)
    assert.equal(existsSync(join(scopeDir, `${skillA}-validator-v1.md`)), false)
    assert.equal(existsSync(join(scopeDir, `${skillA}-v3.md`)), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('purgeByContentScan clears active_version when only a skill_version matches', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-dangling-version-'))
  const dbFile = join(root, 'novera.db')
  const skillsRoot = join(root, 'skills')
  const raw = new DatabaseSync(dbFile)
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p) }
    },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
    for (const sql of MIGRATIONS) db.exec(sql)
    const scope = '55555555-5555-4555-8555-555555555555'
    const skills = createSkillStore(shim)
    const needle = 'DANGLING_VERSION_NEEDLE'

    const makeInput = (skillId, workflow, activate) => ({
      scope,
      skillId,
      name: skillId,
      description: 'plain description',
      triggerText: 'trigger',
      prerequisites: 'none',
      workflow,
      exceptions: 'none',
      verification: 'check',
      positiveExamples: [],
      negativeExamples: [],
      evidenceRefs: [],
      diffSummary: 'initial',
      content: '---\nname: test\n---\nSafe body\n',
      contentHash: 'c'.repeat(64),
      activate,
    })

    const keepSkillId = 'novera-keep-other-version'
    const keepLearned = publishSkillAtomically(
      skillsRoot, scope, keepSkillId, '---\nname: keep\n---\nSafe body\n',
    )
    skills.saveSkillVersion(makeInput(keepSkillId, needle, true), 1000)
    skills.saveSkillVersion(makeInput(keepSkillId, 'safe workflow', false), 1001)

    const dropSkillId = 'novera-drop-only-version'
    const dropLearned = publishSkillAtomically(
      skillsRoot, scope, dropSkillId, '---\nname: drop\n---\nSafe body\n',
    )
    skills.saveSkillVersion(makeInput(dropSkillId, needle, true), 1002)

    const res = purgeByContentScan({ db, skills, skillsRoot }, scope, needle, 5000)
    assert.equal(res.walPending, false)
    assert.ok(res.removedSkills >= 2)

    const keepRow = raw.prepare(
      'SELECT status, active_version FROM skills WHERE scope=? AND skill_id=?',
    ).get(scope, keepSkillId)
    assert.equal(keepRow.status, 'disabled')
    assert.equal(keepRow.active_version, null)
    assert.equal(
      raw.prepare(
        `SELECT count(*) AS c FROM skill_versions v
         JOIN skills s ON s.id=v.skill_row_id AND s.scope=v.scope
         WHERE v.scope=? AND s.skill_id=?`,
      ).get(scope, keepSkillId).c,
      1,
    )
    assert.equal(existsSync(keepLearned), false)

    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM skills WHERE scope=? AND skill_id=?').get(scope, dropSkillId).c,
      0,
    )
    assert.equal(
      raw.prepare(
        `SELECT count(*) AS c FROM skill_versions v
         JOIN skills s ON s.id=v.skill_row_id AND s.scope=v.scope
         WHERE v.scope=? AND s.skill_id=?`,
      ).get(scope, dropSkillId).c,
      0,
    )
    assert.equal(existsSync(dropLearned), false)
  } finally {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('commitMemoryAction forget wires purgeByFactId when purge deps are supplied', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-commit-purge-'))
  const dbFile = join(root, 'novera.db')
  const raw = new DatabaseSync(dbFile)
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p) }
    },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
    for (const sql of MIGRATIONS) db.exec(sql)
    const scope = '44444444-4444-4444-8444-444444444444'
    const privateStore = createPrivateStore(shim)
    const mem = privateStore.remember(scope, { kind: 'note', body: 'commit purge memory' }, 1000)
    const result = commitMemoryAction({
      privateStore,
      grants: {},
      resolvedScope: scope,
      scopeKind: 'project',
      action: { type: 'forget', scopeKind: 'project', fact: mem.fact },
      nowMs: 4000,
      purge: { db },
    })
    assert.equal(result?.forgotten, true)
    assert.equal(privateStore.getByFact(scope, mem.fact), undefined)
    assert.equal(getLastPurgeAt(db), 4000)
    assert.equal(
      raw.prepare('SELECT count(*) AS c FROM restore_exclusions WHERE scope=? AND fact=?').get(scope, mem.fact).c,
      1,
    )
  } finally {
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
