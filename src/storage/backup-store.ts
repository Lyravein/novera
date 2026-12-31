import { reconcileScopeTypedClaims } from './claims-store.js'
import { purgeScopeDecisions } from './admission-store.js'
import { purgeFtsShadowTables } from './purge-hygiene.js'
import type { Database } from 'bun:sqlite'
import { wrapBunDatabase } from './db.js'
import { reconcileExplicitDecisions } from './manual-decisions.js'
import type { MemoryKind } from './private-memory.js'
import { getLastPurgeAt, normalizeBodyHash } from './purge.js'
import { GLOBAL_SCOPE, isValidScope } from './scope.js'

export type ExportedSourceRef = {
  source: string
  task: string
}

export type ExportedMemoryRecord = {
  fact: string
  revision: number
  body: string
  kind: MemoryKind
  origin: 'verified-project' | 'explicit-user'
  epistemicClass?: string
  status?: string
  typedKey?: string | null
  userOverride?: boolean
  fingerprint?: string | null
  recordedAt?: number
  validUntil?: number | null
  lastVerifiedAt?: number | null
  createdAt: number
  updatedAt: number
  sources: ExportedSourceRef[]
}

export type ExportedProjectRecord = {
  id: string
  hostProjectId: string
  canonicalRoot: string
  directory: string
}

export type RestoreMode = 'merge' | 'selective' | 'replace'

export type RestoreResult = {
  imported: number
  skippedExcluded: number
  skippedUncertain: number
  skippedDuplicate: number
  skippedFiltered: number
  snapshotFile: string
}

type MemoryExportRow = {
  id: number
  fact: string
  revision: number
  body: string
  kind: MemoryKind | null
  epistemic_class: string | null
  created_at: number | null
  updated_at: number | null
  claim_status: string | null
  typed_key: string | null
  user_override: number | null
  fingerprint: string | null
  recorded_at: number | null
  valid_until: number | null
  last_verified_at: number | null
}

type EvidenceExportRow = {
  memory: number
  source: string
  task: string
}

type ProjectExportRow = {
  id: string
  host_project_id: string
  canonical_root: string
  directory: string
}

export type BackupStore = ReturnType<typeof createBackupStore>

export function createBackupStore(
  db: Database,
  deps: {
    backupsDir: () => string
    preRestoreSnapshot: () => string
  },
) {
  function assertScope(scope: string) {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function exportScope(scope: string): {
    memories: ExportedMemoryRecord[]
    projects: ExportedProjectRecord[]
  } {
    assertScope(scope)
    const memRows = db.query<MemoryExportRow, [string]>(
      `SELECT m.id, m.fact, m.revision, m.body, mm.kind, mm.epistemic_class, mm.created_at, mm.updated_at,
              mc.status AS claim_status, mc.typed_key, mc.user_override, mc.fingerprint,
              mc.recorded_at, mc.valid_until, mc.last_verified_at
       FROM memories m
       LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
       LEFT JOIN memory_claims mc ON mc.scope=m.scope AND mc.fact=m.fact
       WHERE m.scope=? AND m.active=1
       ORDER BY m.id ASC`,
    ).all(scope)

    const evRows = db.query<EvidenceExportRow, [string]>(
      `SELECT e.memory, e.source, o.task
       FROM evidence e
       JOIN observations o ON o.scope=e.scope AND o.source=e.source
       WHERE e.scope=?
       ORDER BY e.memory ASC, e.source ASC`,
    ).all(scope)

    const evByMemory = new Map<number, ExportedSourceRef[]>()
    for (const row of evRows) {
      const list = evByMemory.get(row.memory) ?? []
      list.push({ source: row.source, task: row.task })
      evByMemory.set(row.memory, list)
    }

    const memories: ExportedMemoryRecord[] = memRows.map((row) => ({
      fact: row.fact,
      revision: row.revision,
      body: row.body,
      kind: row.kind ?? 'fact',
      origin: row.epistemic_class === 'user_asserted' ? 'explicit-user' : 'verified-project',
      epistemicClass: row.epistemic_class ?? 'verified_observation',
      status: row.claim_status ?? 'active',
      typedKey: row.typed_key,
      userOverride: row.user_override === 1,
      fingerprint: row.fingerprint,
      recordedAt: row.recorded_at ?? row.created_at ?? 0,
      validUntil: row.valid_until,
      lastVerifiedAt: row.last_verified_at,
      createdAt: row.created_at ?? 0,
      updatedAt: row.updated_at ?? 0,
      sources: evByMemory.get(row.id) ?? [],
    }))

    const projects: ExportedProjectRecord[] = []
    if (scope !== GLOBAL_SCOPE) {
      const proj = db.query<ProjectExportRow, [string]>(
        'SELECT id, host_project_id, canonical_root, directory FROM projects WHERE id=?',
      ).get(scope)
      if (proj) {
        projects.push({
          id: proj.id,
          hostProjectId: proj.host_project_id,
          canonicalRoot: proj.canonical_root,
          directory: proj.directory,
        })
      }
    }

    return { memories, projects }
  }

  function hasExcludedSource(
    scope: string,
    fact: string,
    sources: readonly ExportedSourceRef[],
    body?: string,
  ): boolean {
    assertScope(scope)
    if (db.query('SELECT 1 FROM exclusions WHERE scope=? AND source=?').get(scope, `fact:${fact}`)) {
      return true
    }
    for (const ref of sources) {
      if (db.query('SELECT 1 FROM exclusions WHERE scope=? AND source=?').get(scope, ref.source)) {
        return true
      }
    }
    if (typeof body === 'string' && body.length > 0) {
      const hash = normalizeBodyHash(body)
      if (db.query('SELECT 1 FROM restore_exclusions WHERE scope=? AND content_sha256=?').get(scope, hash)) {
        return true
      }
    }
    return false
  }

  function lastPurgeAt(): number {
    return getLastPurgeAt(wrapBunDatabase(db))
  }

  function activeBodySet(scope: string): { facts: Set<string>; bodies: Set<string> } {
    assertScope(scope)
    const rows = db.query<{ fact: string; body: string; origin: string; kind: string; typed_key: string | null }, [string]>(
      `SELECT m.fact, m.body, coalesce(mm.kind,'fact') kind, c.typed_key,
        CASE WHEN mm.epistemic_class='user_asserted' THEN 'explicit-user' ELSE 'verified-project' END origin
       FROM memories m LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
       LEFT JOIN memory_claims c ON c.scope=m.scope AND c.fact=m.fact WHERE m.scope=? AND m.active=1`,
    ).all(scope)
    return {
      facts: new Set(rows.map((r) => r.fact)),
      bodies: new Set(rows.filter(r => !r.typed_key).map(r => JSON.stringify([r.origin, r.kind, r.body]))),
    }
  }

  function applyRestore(input: {
    scope: string
    mode: RestoreMode
    kinds?: readonly MemoryKind[]
    records: readonly ExportedMemoryRecord[]
  }): RestoreResult {
    const { scope, mode, kinds, records } = input
    assertScope(scope)

    // Pre-restore consistent snapshot must succeed before any mutation.
    const snapshotFile = deps.preRestoreSnapshot()

    db.exec('SAVEPOINT novera_restore')
    try {
    if (mode === 'replace') {
      purgeScopeDecisions(wrapBunDatabase(db), scope)
      // Decision summaries are copies of the old scope's memories.
      db.run(`DELETE FROM checkpoints WHERE scope=? AND card_kind='session_card'
        AND (memory_refs<>'[]' OR decisions<>'[]')`, [scope])
      db.run('DELETE FROM memories WHERE scope=?', [scope])
      db.run('DELETE FROM memory_meta WHERE scope=?', [scope])
      db.run('DELETE FROM memory_claims WHERE scope=?', [scope])
      purgeFtsShadowTables(wrapBunDatabase(db))
      db.run('DELETE FROM pending WHERE scope=?', [scope])
      db.run(
        `DELETE FROM observations WHERE scope=? AND NOT EXISTS
         (SELECT 1 FROM evidence WHERE scope=observations.scope AND source=observations.source)`,
        [scope],
      )
    }

    const { facts, bodies } = activeBodySet(scope)
    let imported = 0
    let skippedExcluded = 0
    let skippedUncertain = 0
    let skippedDuplicate = 0
    let skippedFiltered = 0

    for (const rec of records) {
      if (hasExcludedSource(scope, rec.fact, rec.sources, rec.body)) {
        skippedExcluded++
        continue
      }
      if (rec.origin === 'verified-project' &&
          (rec.epistemicClass === 'verified_observation' || rec.epistemicClass === undefined) &&
          (rec.status ?? 'active') === 'active' && rec.sources.length === 0) {
        skippedUncertain++
        continue
      }
      if (mode === 'selective' && kinds && !kinds.includes(rec.kind)) {
        skippedFiltered++
        continue
      }
      // An assertion and an observation may agree today but have distinct provenance.
      const identity = JSON.stringify([rec.origin, rec.kind, rec.body])
      if (mode !== 'replace' && (facts.has(rec.fact) || (!rec.typedKey && bodies.has(identity)))) {
        skippedDuplicate++
        continue
      }

      const maxRev = db.query<{ rev: number | null }, [string, string]>(
        'SELECT max(revision) AS rev FROM memories WHERE scope=? AND fact=?',
      ).get(scope, rec.fact)?.rev ?? 0
      const revision = Math.max(rec.revision, maxRev + 1)

      db.run('UPDATE memories SET active=0 WHERE scope=? AND fact=? AND active=1', [scope, rec.fact])
      const insertMem = db.run(
        'INSERT INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,1)',
        [scope, rec.fact, revision, rec.body],
      )
      const memId = Number(insertMem.lastInsertRowid)
      // Legacy in-process records without an explicit epistemicClass keep the
      // verified-project taxonomy that automatic observations use, so explicit
      // decisions continue to retire them; archive restores set imported explicitly.
      const epistemic = rec.epistemicClass ?? (rec.origin === 'explicit-user' ? 'user_asserted' : 'verified_observation')
      const status = rec.status ?? (epistemic === 'user_asserted' ? 'active' : 'suspect')
      db.run(
        `INSERT INTO memory_meta(scope, fact, kind, epistemic_class, created_at, updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(scope, fact) DO UPDATE SET kind=excluded.kind, epistemic_class=excluded.epistemic_class,
           updated_at=excluded.updated_at`,
        [scope, rec.fact, rec.kind, epistemic, rec.createdAt, rec.updatedAt],
      )
      const typedKey = rec.typedKey !== undefined
        ? rec.typedKey
        : (rec.fact === 'runner' || rec.fact === 'manager' ? `claim:${rec.fact}` : null)
      db.run(
        `INSERT INTO memory_claims(scope, fact, status, epistemic_class, typed_key, user_override, fingerprint,
           recorded_at, valid_until, last_verified_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(scope, fact) DO UPDATE SET status=excluded.status, epistemic_class=excluded.epistemic_class,
           typed_key=excluded.typed_key, user_override=excluded.user_override, fingerprint=excluded.fingerprint,
           valid_until=excluded.valid_until, last_verified_at=excluded.last_verified_at`,
        [
          scope, rec.fact, status, epistemic, typedKey, rec.userOverride ? 1 : 0, rec.fingerprint ?? null,
          rec.recordedAt ?? rec.createdAt, rec.validUntil ?? null, rec.lastVerifiedAt ?? null,
        ],
      )

      for (const ref of rec.sources) {
        db.run('INSERT OR IGNORE INTO observations(scope, source, task) VALUES(?,?,?)', [scope, ref.source, ref.task])
        db.run('INSERT OR IGNORE INTO evidence(scope, source, memory) VALUES(?,?,?)', [scope, ref.source, memId])
      }

      facts.add(rec.fact)
      if (!rec.typedKey) bodies.add(identity)
      imported++
    }

    reconcileExplicitDecisions(wrapBunDatabase(db), scope)
    reconcileScopeTypedClaims(wrapBunDatabase(db), scope)
    db.run('DELETE FROM pending WHERE scope=?', [scope])
    db.run('INSERT INTO generations VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1', [scope])
    db.exec("INSERT INTO memory_fts(memory_fts) VALUES('integrity-check')")
    const result: RestoreResult = {
      imported,
      skippedExcluded,
      skippedUncertain,
      skippedDuplicate,
      skippedFiltered,
      snapshotFile,
    }
    db.exec('RELEASE novera_restore')
    return result
    } catch (error) {
      db.exec('ROLLBACK TO novera_restore')
      db.exec('RELEASE novera_restore')
      throw error
    }
  }

  return {
    backupsDir: deps.backupsDir,
    exportScope,
    hasExcludedSource,
    activeBodySet,
    applyRestore,
    lastPurgeAt,
  }
}
