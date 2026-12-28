import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { publishSkillAtomically, stageSkillDraft } from '../../dist/skills/publisher.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'

async function automatedCheckpoint({ shim, scope, dir }, continuity, prefix) {
  const directory = realpathSync(dir)
  const sessionID = 'automatic-checkpoint'
  const model = { providerID: 'local', id: 'test' }
  const summary = prefix + '_summary'
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Refactor ' + prefix + '_prompt' }] },
    { role: 'assistant', content: [{ type: 'text', text: summary }] },
  ]
  const hooks = {}
  const registered = { async dispose() {} }
  const finished = Promise.withResolvers()
  const handle = await attachLifecycleHooks({
    ctx: {
      session: {
        async hook(name, fn) { hooks[name] = fn; return registered },
        async get() { return { location: { directory } } },
      },
      tool: { hook: async () => registered },
      provider: { get: async () => undefined },
      event: {
        async *subscribe({ signal }) {
          await hooks.compaction({ sessionID, messages, model })
          yield { type: 'session.compaction.ended', data: { sessionID, model, text: summary } }
          finished.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        },
      },
    },
    scope: { id: scope, directory, canonicalRoot: directory },
    continuity, privateStore: createPrivateStore(shim), grants: {}, memory: () => ({}),
    onDiagnostic: () => finished.reject(new Error('Automated checkpoint hook failed')),
  })
  try {
    await finished.promise
  } finally {
    await handle.dispose()
  }
  return (raw) => {
    const row = raw.prepare('SELECT * FROM checkpoints WHERE scope=? AND session_id=?').get(scope, sessionID)
    assert.ok(row?.status === 'compacted' && row.goal.includes('refactor'), 'Automated checkpoint category')
    assert.ok(!JSON.stringify(row).toLowerCase().includes(prefix.toLowerCase()), 'Automated checkpoint privacy')
  }
}

function seedSkill(skills, root, scope, key, marker, versionOnly = false) {
  const skillId = 'novera-' + key
  const description = versionOnly ? 'Build workflow' : marker
  const content = `---\nname: ${skillId}\ndescription: ${description}\n---\n${marker}\n`
  const staged = stageSkillDraft(root, scope, skillId, 1, content)
  const learned = publishSkillAtomically(root, scope, skillId, content)
  function save(markdown, activate) {
    return skills.saveSkillVersion({
      scope, skillId, name: skillId, description, content: markdown, activate,
      contentHash: createHash('sha256').update(markdown).digest('hex'),
      triggerText: 'build', prerequisites: 'none', workflow: 'Run build', exceptions: 'none',
      verification: 'check', positiveExamples: [], negativeExamples: [], evidenceRefs: [], diffSummary: 'initial',
    })
  }
  const { skill } = save(content, true)
  const draft = content.replace(marker, 'Retained workflow')
  if (versionOnly) save(draft, false)
  return (raw, removed) => {
    const row = raw.prepare('SELECT * FROM skills WHERE scope=? AND skill_id=?').get(scope, skillId)
    const versions = raw.prepare(
      'SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=? ORDER BY version',
    ).all(scope, skill.id)
    if (removed) {
      if (versionOnly) {
        assert.ok(row?.status === 'disabled' && row.active_version === null, 'Cleared active skill reference')
      } else {
        assert.ok(!row, 'Skill removal')
      }
    } else {
      assert.ok(row?.status === 'active' && row.active_version === 1 && row.description === description, 'Active skill')
      assert.ok(versions[0]?.version === 1 && versions[0].content === content, 'Published skill version')
    }
    assert.equal(versions.length, Number(!removed) + Number(versionOnly), 'Skill version count')
    if (versionOnly) assert.ok(versions.at(-1)?.content === draft, 'Unrelated skill draft')
    for (const [label, path] of [['learned', learned], ['staging', staged]]) {
      assert.equal(existsSync(path), !removed, label)
      if (!removed) assert.ok(readFileSync(path, 'utf8') === content, label)
    }
  }
}

export async function seedSurfaces(fixture, prefix) {
  const { raw, shim, scope, other, skillsRoot, dir } = fixture
  const continuity = createContinuityStore(shim)
  const learning = createLearningStore(shim)
  const skills = createSkillStore(shim)
  const checkAutomatic = await automatedCheckpoint(fixture, continuity, prefix)
  checkAutomatic(raw)

  function seed(project, key, tag) {
    const goal = tag + '_legacy'
    const situation = tag + '_episode'
    const guidance = tag + '_procedure'
    const payload = JSON.stringify({ note: tag + '_job' })
    continuity.upsertCheckpoint({
      scope: project, worktree: dir, sessionId: key, status: 'open', goal, currentState: 'In progress',
      completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [],
    })
    learning.recordEpisode({
      scope: project, worktree: dir, source: key, taskKey: key, category: 'build', situation,
      attempted: 'npm', outcome: 'failed', verified: true,
    })
    const procedure = learning.upsertProcedureWithEvidence({
      scope: project, key, category: 'build', title: 'Build', guidance, triggerTerms: ['build'],
      applicability: 'project', source: key, taskKey: key, outcome: 'verified',
    })
    learning.enqueueJob({
      scope: project, workKey: key, kind: 'reflect', scopeGeneration: learning.scopeGeneration(project), payload,
    })
    const checkSkill = seedSkill(skills, skillsRoot, project, key, tag + '_skill')
    return (connection, removed) => {
      function check(label, sql, id, expected) {
        const rows = connection.prepare(sql).all(project, id)
        assert.equal(rows.length, removed ? 0 : 1, label)
        if (!removed) assert.ok(rows[0].value === expected, label)
      }
      check('Legacy checkpoint', 'SELECT goal AS value FROM checkpoints WHERE scope=? AND session_id=?', key, goal)
      check('Episode', 'SELECT situation AS value FROM episodes WHERE scope=? AND source=?', key, situation)
      check('Procedure', 'SELECT guidance AS value FROM procedures WHERE scope=? AND id=?', procedure.id, guidance)
      check('Evidence', 'SELECT source AS value FROM procedure_evidence WHERE scope=? AND procedure_id=?', procedure.id, key)
      check('Job', 'SELECT payload AS value FROM learning_jobs WHERE scope=? AND work_key=?', key, payload)
      checkSkill(connection, removed)
    }
  }

  const target = seed(scope, 'build-target', prefix)
  const local = seed(scope, 'build-control', 'local_control')
  const foreign = seed(other, 'build-target', 'foreign_control')
  const version = seedSkill(skills, skillsRoot, scope, 'build-version', prefix + '_version', true)
  function check(connection, purged) {
    checkAutomatic(connection)
    target(connection, purged)
    local(connection, false)
    foreign(connection, false)
    version(connection, purged)
  }
  check(raw, false)
  return (connection = raw, purged = true) => check(connection, purged)
}
