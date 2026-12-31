import { reconcileScopeTypedClaims } from './claims-store.js'
import { reconcileExplicitDecisions } from './manual-decisions.js'
import { normalizeBodyHash, purgeFtsShadowTables } from './purge-hygiene.js'
import { purgeScopeDecisions } from './admission-store.js'
import { wrapBunDatabase } from './db.js'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'

export type ProjectScopeSummary = {
  id: string
  hostProjectId: string
  canonicalRoot: string
  directory: string
  createdAt: number
  existsOnDisk: boolean
  memoryCount: number
  procedureCount: number
  skillCount: number
}

export type RelinkResult = {
  sourceScopeId: string
  mode: 'move' | 'copy'
  migratedMemories: number
  migratedProcedures: number
  migratedSkills: number
  migratedCheckpoints: number
  removedOrphanProject: boolean
}

type ProjectRow = {
  id: string
  host_project_id: string
  canonical_root: string
  directory: string
  created_at: number
}

function countByScope(db: Database, sql: string, scope: string): number {
  return db.query<{ cnt: number }, [string]>(sql).get(scope)?.cnt ?? 0
}

/** List non-current project scopes that contain migratable data, prioritizing moved folders. */
export function listRelinkCandidates(db: Database, currentScopeId: string): ProjectScopeSummary[] {
  if (!isValidScope(currentScopeId)) return []
  const current = db.query<{ host_project_id: string }, [string]>(
    'SELECT host_project_id FROM projects WHERE id=?',
  ).get(currentScopeId)
  const rows = db.query<ProjectRow, [string]>(
    'SELECT id, host_project_id, canonical_root, directory, created_at FROM projects WHERE id != ?',
  ).all(currentScopeId)

  const candidates: ProjectScopeSummary[] = []
  for (const row of rows) {
    const memoryCount = countByScope(db, 'SELECT count(*) AS cnt FROM memories WHERE scope=? AND active=1', row.id)
    const procedureCount = countByScope(
      db,
      "SELECT count(*) AS cnt FROM procedures WHERE scope=? AND status NOT IN ('invalidated','archived')",
      row.id,
    )
    const skillCount = countByScope(
      db,
      "SELECT count(*) AS cnt FROM skills WHERE scope=? AND status IN ('draft','active')",
      row.id,
    )
    const existsOnDisk = existsSync(row.directory)
    const checkpointCount = existsOnDisk ? 0 : db.query<{ cnt: number }, [string, number]>(
      `SELECT count(*) AS cnt FROM checkpoints WHERE scope=? AND (` + MIGRATABLE_CHECKPOINT + ')',
    ).get(row.id, Date.now())?.cnt ?? 0
    if (memoryCount === 0 && procedureCount === 0 && skillCount === 0 && checkpointCount === 0) {
      continue
    }
    candidates.push({
      id: row.id,
      hostProjectId: row.host_project_id,
      canonicalRoot: row.canonical_root,
      directory: row.directory,
      createdAt: row.created_at,
      existsOnDisk,
      memoryCount,
      procedureCount,
      skillCount,
    })
  }

  const currentHostId = current?.host_project_id
  candidates.sort((a, b) => {
    if (a.existsOnDisk !== b.existsOnDisk) return a.existsOnDisk ? 1 : -1
    const aHost = a.hostProjectId === currentHostId ? 1 : 0
    const bHost = b.hostProjectId === currentHostId ? 1 : 0
    if (aHost !== bHost) return bHost - aHost
    if (a.memoryCount !== b.memoryCount) return b.memoryCount - a.memoryCount
    return b.createdAt - a.createdAt
  })
  return candidates
}

const MIGRATABLE_CHECKPOINT = `(card_kind='checkpoint' AND status!='completed') OR
  (card_kind='session_card' AND expires_at>?)`

/**
 * Relink (move if source folder no longer exists, otherwise copy) scoped memories, procedures,
 * and skills from an old project scope into the current scope without migrating disclosure grants.
 */
export function relinkProjectScope(
  db: Database,
  input: { fromScopeId: string; toScopeId: string; toWorktree: string; nowMs?: number },
): RelinkResult | undefined {
  const { fromScopeId, toScopeId, toWorktree } = input
  if (!isValidScope(fromScopeId) || !isValidScope(toScopeId) || fromScopeId === toScopeId) {
    return undefined
  }
  const source = db.query<ProjectRow, [string]>(
    'SELECT id, host_project_id, canonical_root, directory, created_at FROM projects WHERE id=?',
  ).get(fromScopeId)
  if (!source) return undefined

  const nowMs = input.nowMs ?? Date.now()
  const mode: 'move' | 'copy' = existsSync(source.directory) ? 'copy' : 'move'

  return db.transaction(() => {
    db.run(
      'INSERT OR IGNORE INTO exclusions(scope, source) SELECT ?, source FROM exclusions WHERE scope=?',
      [toScopeId, fromScopeId],
    )
    db.run(
      'INSERT OR IGNORE INTO restore_exclusions SELECT ?, content_sha256, fact, purged_at FROM restore_exclusions WHERE scope=?',
      [toScopeId, fromScopeId],
    )
    const forgotten = db.query('SELECT 1 FROM restore_exclusions WHERE scope=? AND content_sha256=?')
    const excluded = new Set(
      db.query<{ source: string }, [string]>('SELECT source FROM exclusions WHERE scope=?')
        .all(toScopeId)
        .map((r) => r.source),
    )

    const obs = db.query<{ source: string; task: string }, [string]>(
      'SELECT source, task FROM observations WHERE scope=?',
    ).all(fromScopeId)
    for (const o of obs) {
      if (!excluded.has(o.source)) {
        db.run('INSERT OR IGNORE INTO observations(scope, source, task) VALUES(?,?,?)', [toScopeId, o.source, o.task])
      }
    }

    let migratedMemories = 0
    const activeMemories = db.query<{ id: number; fact: string; revision: number; body: string }, [string]>(
      'SELECT id, fact, revision, body FROM memories WHERE scope=? AND active=1',
    ).all(fromScopeId)
    for (const mem of activeMemories) {
      if (excluded.has(`fact:${mem.fact}`) || forgotten.get(toScopeId, normalizeBodyHash(mem.body))) continue
      const evRows = db.query<{ source: string }, [string, number]>(
        'SELECT source FROM evidence WHERE scope=? AND memory=?',
      ).all(fromScopeId, mem.id)
      if (evRows.some(ev => excluded.has(ev.source))) continue
      const existing = db.query<{ id: number }, [string, string]>(
        'SELECT id FROM memories WHERE scope=? AND fact=? AND active=1',
      ).get(toScopeId, mem.fact)
      if (existing) continue

      const inserted = db.run(
        'INSERT OR IGNORE INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,1)',
        [toScopeId, mem.fact, mem.revision, mem.body],
      )
      if (inserted.changes === 0) continue
      const newMemId = Number(inserted.lastInsertRowid)
      migratedMemories++

      const meta = db.query<{ kind: string; epistemic_class: string; created_at: number; updated_at: number }, [string, string]>(
        'SELECT kind, epistemic_class, created_at, updated_at FROM memory_meta WHERE scope=? AND fact=?',
      ).get(fromScopeId, mem.fact)
      if (meta) {
        db.run(
          'INSERT OR IGNORE INTO memory_meta(scope, fact, kind, epistemic_class, created_at, updated_at) VALUES(?,?,?,?,?,?)',
          [toScopeId, mem.fact, meta.kind, meta.epistemic_class, meta.created_at, meta.updated_at],
        )
      }
      const claim = db.query<{
        status: string
        epistemic_class: string
        typed_key: string | null
        supersedes_id: string | null
        user_override: number
        fingerprint: string | null
        recorded_at: number
        valid_until: number | null
        last_verified_at: number | null
      }, [string, string]>(
        `SELECT status, epistemic_class, typed_key, supersedes_id, user_override, fingerprint,
                recorded_at, valid_until, last_verified_at FROM memory_claims WHERE scope=? AND fact=?`,
      ).get(fromScopeId, mem.fact)
      if (claim) {
        db.run(
          `INSERT OR IGNORE INTO memory_claims(
             scope, fact, status, epistemic_class, typed_key, supersedes_id, user_override,
             fingerprint, recorded_at, valid_until, last_verified_at
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          [
            toScopeId, mem.fact, claim.status, claim.epistemic_class, claim.typed_key, claim.supersedes_id,
            claim.user_override, claim.fingerprint, claim.recorded_at, claim.valid_until, claim.last_verified_at,
          ],
        )
      }
      for (const ev of evRows) {
        db.run('INSERT OR IGNORE INTO evidence(scope, source, memory) VALUES(?,?,?)', [toScopeId, ev.source, newMemId])
      }
    }

    let migratedProcedures = 0
    const procs = db.query<{
      id: string
      key: string
      category: string
      title: string
      guidance: string
      trigger_terms: string
      applicability: string
      status: string
      confidence: number
      verified_tasks: number
      reuse_successes: number
      reuse_failures: number
      last_verified_at: number
      created_at: number
      updated_at: number
    }, [string]>(
      "SELECT * FROM procedures WHERE scope=? AND status NOT IN ('invalidated','archived')",
    ).all(fromScopeId)
    for (const proc of procs) {
      const exists = db.query<{ id: string }, [string, string]>(
        'SELECT id FROM procedures WHERE scope=? AND key=?',
      ).get(toScopeId, proc.key)
      if (exists) continue
      const newProcId = randomUUID()
      db.run(
        `INSERT INTO procedures(
          id, scope, key, category, title, guidance, trigger_terms, applicability,
          status, confidence, verified_tasks, reuse_successes, reuse_failures,
          last_verified_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          newProcId, toScopeId, proc.key, proc.category, proc.title, proc.guidance,
          proc.trigger_terms, proc.applicability, proc.status, proc.confidence,
          proc.verified_tasks, proc.reuse_successes, proc.reuse_failures,
          proc.last_verified_at, proc.created_at, proc.updated_at,
        ],
      )
      migratedProcedures++
      const pEvs = db.query<{ source: string; task_key: string; outcome: string; created_at: number }, [string, string]>(
        'SELECT source, task_key, outcome, created_at FROM procedure_evidence WHERE scope=? AND procedure_id=?',
      ).all(fromScopeId, proc.id)
      for (const pev of pEvs) {
        if (!excluded.has(pev.source)) {
          db.run(
            'INSERT OR IGNORE INTO procedure_evidence(scope, procedure_id, source, task_key, outcome, created_at) VALUES(?,?,?,?,?,?)',
            [toScopeId, newProcId, pev.source, pev.task_key, pev.outcome, pev.created_at],
          )
        }
      }
    }

    let migratedSkills = 0
    const skills = db.query<{
      id: string
      skill_id: string
      name: string
      description: string
      status: string
      active_version: number | null
      source_procedure_id: string | null
      created_at: number
      updated_at: number
    }, [string]>(
      "SELECT * FROM skills WHERE scope=? AND status != 'archived'",
    ).all(fromScopeId)
    for (const sk of skills) {
      const exists = db.query<{ id: string }, [string, string]>(
        'SELECT id FROM skills WHERE scope=? AND skill_id=?',
      ).get(toScopeId, sk.skill_id)
      if (exists) continue
      const newSkillRowId = randomUUID()
      db.run(
        `INSERT INTO skills(
          id, scope, skill_id, name, description, status, active_version,
          source_procedure_id, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          newSkillRowId, toScopeId, sk.skill_id, sk.name, sk.description,
          sk.status, sk.active_version, sk.source_procedure_id, sk.created_at, sk.updated_at,
        ],
      )
      migratedSkills++

      const vers = db.query<{
        version: number
        content: string
        content_hash: string
        trigger_text: string
        prerequisites: string
        workflow: string
        exceptions: string
        verification: string
        positive_examples: string
        negative_examples: string
        evidence_refs: string
        diff_summary: string
        status: string
        created_at: number
      }, [string, string]>(
        'SELECT * FROM skill_versions WHERE scope=? AND skill_row_id=?',
      ).all(fromScopeId, sk.id)
      for (const ver of vers) {
        db.run(
          `INSERT INTO skill_versions(
            id, scope, skill_row_id, version, content, content_hash, trigger_text,
            prerequisites, workflow, exceptions, verification, positive_examples,
            negative_examples, evidence_refs, diff_summary, status, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            randomUUID(), toScopeId, newSkillRowId, ver.version, ver.content, ver.content_hash,
            ver.trigger_text, ver.prerequisites, ver.workflow, ver.exceptions, ver.verification,
            ver.positive_examples, ver.negative_examples, ver.evidence_refs, ver.diff_summary,
            ver.status, ver.created_at,
          ],
        )
      }

      const evals = db.query<{ version: number; source: string; outcome: string; note: string; created_at: number }, [string, string]>(
        'SELECT version, source, outcome, note, created_at FROM skill_evaluations WHERE scope=? AND skill_row_id=?',
      ).all(fromScopeId, sk.id)
      for (const ev of evals) {
        db.run(
          'INSERT OR IGNORE INTO skill_evaluations(id, scope, skill_row_id, version, source, outcome, note, created_at) VALUES(?,?,?,?,?,?,?,?)',
          [randomUUID(), toScopeId, newSkillRowId, ev.version, ev.source, ev.outcome, ev.note, ev.created_at],
        )
      }
    }

    const companions = db.query<{
      target_skill_id: string
      target_fingerprint: string
      guidance: string
      trigger_terms: string
      status: string
      created_at: number
      updated_at: number
    }, [string]>(
      'SELECT target_skill_id, target_fingerprint, guidance, trigger_terms, status, created_at, updated_at FROM skill_companions WHERE scope=?',
    ).all(fromScopeId)
    for (const cp of companions) {
      db.run(
        `INSERT OR IGNORE INTO skill_companions(
          id, scope, target_skill_id, target_fingerprint, guidance, trigger_terms, status, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?)`,
        [randomUUID(), toScopeId, cp.target_skill_id, cp.target_fingerprint, cp.guidance, cp.trigger_terms, cp.status, cp.created_at, cp.updated_at],
      )
    }

    const episodes = db.query<{
      worktree: string
      task_key: string
      source: string
      category: string
      situation: string
      attempted: string
      failure_kind: string | null
      recovery: string | null
      outcome: string
      verified: number
      created_at: number
      updated_at: number
    }, [string]>('SELECT * FROM episodes WHERE scope=?').all(fromScopeId)
    for (const ep of episodes) {
      if (!excluded.has(ep.source)) {
        db.run(
          `INSERT OR IGNORE INTO episodes(
            id, scope, worktree, task_key, source, category, situation, attempted,
            failure_kind, recovery, outcome, verified, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            randomUUID(), toScopeId, toWorktree, ep.task_key, ep.source, ep.category,
            ep.situation, ep.attempted, ep.failure_kind, ep.recovery, ep.outcome,
            ep.verified, ep.created_at, ep.updated_at,
          ],
        )
      }
    }

    db.run(
      'INSERT OR IGNORE INTO learning_settings(scope, inference_mode, custom_model, paused, local_only_disclosure, updated_at) SELECT ?, inference_mode, custom_model, paused, local_only_disclosure, updated_at FROM learning_settings WHERE scope=?',
      [toScopeId, fromScopeId],
    )
    db.run(
      'INSERT OR IGNORE INTO skill_settings(scope, evolution_mode, updated_at) SELECT ?, evolution_mode, updated_at FROM skill_settings WHERE scope=?',
      [toScopeId, fromScopeId],
    )

    reconcileExplicitDecisions(wrapBunDatabase(db), toScopeId)
    reconcileScopeTypedClaims(wrapBunDatabase(db), toScopeId)
    let migratedCheckpoints = 0
    if (mode === 'move') {
      const cps = db.query<{
        session_id: string
        revision: number
        status: string
        goal: string
        current_state: string
        completed_work: string
        decisions: string
        blockers: string
        open_tasks: string
        next_steps: string
        memory_refs: string
        model_id: string | null
        resumed: number
        created_at: number
        updated_at: number
        topic_terms: string
        expires_at: number | null
        card_kind: string
      }, [string, number]>(
        'SELECT * FROM checkpoints WHERE scope=? AND (' + MIGRATABLE_CHECKPOINT + ')',
      ).all(fromScopeId, nowMs)
      for (const cp of cps) {
        // A card may carry decision text and FTS terms from an excluded or superseded memory.
        if (cp.card_kind === 'session_card' && db.query(`SELECT 1 FROM json_each(?) ref
          WHERE NOT EXISTS (SELECT 1 FROM memories old JOIN memories dest
            ON dest.fact=old.fact AND dest.body=old.body AND dest.scope=? AND dest.active=1
            WHERE old.scope=? AND old.active=1 AND old.fact=ref.value)`)
          .get(cp.memory_refs, toScopeId, fromScopeId)) continue
        const res = db.run(
          `INSERT OR IGNORE INTO checkpoints(
            id, scope, worktree, session_id, revision, status, goal, current_state,
            completed_work, decisions, blockers, open_tasks, next_steps, memory_refs,
            model_id, resumed, created_at, updated_at, topic_terms, expires_at, card_kind
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            randomUUID(), toScopeId, toWorktree, cp.session_id, cp.revision, cp.status,
            cp.goal, cp.current_state, cp.completed_work, cp.decisions, cp.blockers,
            cp.open_tasks, cp.next_steps, cp.memory_refs, cp.model_id, cp.resumed,
            cp.created_at, cp.updated_at, cp.topic_terms, cp.expires_at, cp.card_kind,
          ],
        )
        if (res.changes > 0) migratedCheckpoints++
      }

      purgeScopeDecisions(wrapBunDatabase(db), fromScopeId, true)
      for (const table of [
        'retrieval_metrics', 'memories', 'memory_meta', 'memory_claims', 'observations', 'pending', 'exclusions',
        'procedures', 'skills', 'skill_companions', 'episodes', 'checkpoints',
        'learning_jobs', 'proactive_notices', 'learning_settings', 'skill_settings',
        'disclosure_grants', 'policy_revisions', 'import_cursors', 'import_seen_sessions',
        'generations', 'restore_exclusions', 'scheduler_leases',
      ]) {
        db.run(`DELETE FROM ${table} WHERE scope=?`, [fromScopeId])
      }
      db.run('DELETE FROM projects WHERE id=?', [fromScopeId])
      purgeFtsShadowTables(wrapBunDatabase(db))
    }

    db.run('INSERT INTO generations(scope, epoch) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1', [toScopeId])

    return {
      sourceScopeId: fromScopeId,
      mode,
      migratedMemories,
      migratedProcedures,
      migratedSkills,
      migratedCheckpoints,
      removedOrphanProject: mode === 'move',
    }
  }).immediate()
}
