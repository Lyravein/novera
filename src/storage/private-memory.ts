import { purgeFactSessionCards } from './purge-hygiene.js'
import { createClaimsStore, reconcileTypedClaims } from './claims-store.js'
import { purgeFactDecisions } from './admission-store.js'
import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { wrapBunDatabase } from './db.js'
import { parseExplicitDecision, retireConflictingAutomaticFacts } from './manual-decisions.js'
import { deriveOpaqueMemoryId } from './opaque-id.js'
import { purgeFtsShadowTables } from './purge.js'
import { isValidScope } from './scope.js'

import { legacyOriginFromEpistemic } from '../claims/state-machine.js'

export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'procedure', 'note'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

export type MemoryEpistemicClass =
  | 'verified_observation'
  | 'user_asserted'
  | 'agent_inferred'
  | 'imported'
  | 'derived'

export type ClaimStatus =
  | 'candidate'
  | 'active'
  | 'suspect'
  | 'conflicted'
  | 'quarantined'
  | 'invalidated'
  | 'retired'
  | 'archived'

export type PrivateMemoryItem = {
  id: number
  opaqueId: string
  scope: string
  fact: string
  revision: number
  body: string
  kind: MemoryKind
  origin: 'verified-project' | 'explicit-user'
  epistemicClass: MemoryEpistemicClass
  status: ClaimStatus
  typedKey: string | null
  userOverride: boolean
  fingerprint: string | null
  createdAt: number
  updatedAt: number
}

type MemoryRow = {
  id: number
  scope: string
  fact: string
  revision: number
  body: string
  kind: MemoryKind | null
  epistemic_class: MemoryEpistemicClass | null
  created_at: number | null
  updated_at: number | null
  claim_status: ClaimStatus | null
  typed_key: string | null
  user_override: number | null
  fingerprint: string | null
}

function effectiveEpistemicClass(row: MemoryRow): MemoryEpistemicClass {
  return row.epistemic_class ?? 'verified_observation'
}

function effectiveStatus(row: MemoryRow): ClaimStatus {
  return row.claim_status ?? 'active'
}

function toItem(row: MemoryRow): PrivateMemoryItem {
  const epistemicClass = effectiveEpistemicClass(row)
  return {
    id: row.id,
    opaqueId: deriveOpaqueMemoryId(row.scope, row.fact, row.revision),
    scope: row.scope,
    fact: row.fact,
    revision: row.revision,
    body: row.body,
    kind: row.kind ?? 'fact',
    origin: legacyOriginFromEpistemic(epistemicClass) === 'explicit-user' ? 'explicit-user' : 'verified-project',
    epistemicClass,
    status: effectiveStatus(row),
    typedKey: row.typed_key ?? null,
    userOverride: row.user_override === 1,
    fingerprint: row.fingerprint ?? null,
    createdAt: row.created_at ?? 0,
    updatedAt: row.updated_at ?? 0,
  }
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return db.query(`PRAGMA table_info(${table})`).all().some(
    (row) => String((row as { name?: unknown }).name ?? '') === column,
  )
}

function hasMemoryClaims(db: Database): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_claims'").get())
}

function hasEpistemicMeta(db: Database): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_meta'").get()) &&
    hasColumn(db, 'memory_meta', 'epistemic_class')
}

type RowSql = { columns: string; joins: string; claimEligible: string }

function inspectRowSchema(db: Database): { claims: boolean; meta: boolean; epistemic: boolean } {
  const claims = hasMemoryClaims(db)
  const meta = Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_meta'").get())
  const epistemic = meta && Boolean(db.query(
    "SELECT 1 FROM pragma_table_info('memory_meta') WHERE name='epistemic_class'",
  ).get())
  return { claims, meta, epistemic }
}

function buildRowSql({ claims, meta, epistemic }: { claims: boolean; meta: boolean; epistemic: boolean }): RowSql {
  const metaColumns = epistemic
    ? 'mm.kind, mm.epistemic_class, mm.created_at, mm.updated_at'
    : "mm.kind, CASE mm.origin WHEN 'explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END AS epistemic_class, mm.created_at, mm.updated_at"
  const columns = `m.id, m.scope, m.fact, m.revision, m.body, ${meta ? metaColumns : 'NULL AS kind, NULL AS epistemic_class, NULL AS created_at, NULL AS updated_at'}, ${claims ? 'mc.status AS claim_status, mc.typed_key, mc.user_override, mc.fingerprint' : 'NULL AS claim_status, NULL AS typed_key, NULL AS user_override, NULL AS fingerprint'}`
  const joins = `${meta ? 'LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact' : ''}
  ${claims ? 'LEFT JOIN memory_claims mc ON mc.scope=m.scope AND mc.fact=m.fact' : ''}`
  const claimEligible = claims ? "AND (mc.fact IS NULL OR mc.status='active')" : ''
  return { columns, joins, claimEligible }
}

/** Reads degrade on pre-V11 schemas without dedicated memory_meta/claims tables. */
function rowSelect(db: Database, cache: { sql?: RowSql; schema?: ReturnType<typeof inspectRowSchema> }): RowSql {
  if (!cache.sql) {
    cache.schema = inspectRowSchema(db)
    cache.sql = buildRowSql(cache.schema)
  }
  return cache.sql
}

function clampLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) return 20
  return Math.min(limit, 50)
}

function sanitizeFtsQuery(raw: string): string | undefined {
  const cleaned = raw.replace(/["\x00-\x1f\x7f]/g, ' ').trim()
  if (!cleaned || cleaned.length > 128) return undefined
  return `"${cleaned}"`
}

export type PrivateMemoryStore = ReturnType<typeof createPrivateStore>

export function createPrivateStore(db: Database) {
  const sqlite = wrapBunDatabase(db)
  const rowCache: { sql?: RowSql; schema?: ReturnType<typeof inspectRowSchema> } = {}
  const rowSql = () => rowSelect(db, rowCache)

  function assertScope(scope: string) {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  /**
   * Deterministic revision fingerprint across all mutations in a scope.
   * Does not alter generations.epoch so Slice 1A prepare() ordering stays intact.
   */
  function changeStamp(): string {
    const changes = sqlite.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n ?? -1
    const version = sqlite.query<{ data_version: number }, []>('SELECT data_version FROM pragma_data_version').get()?.data_version ?? -1
    return `${changes}:${version}`
  }

  function scopeRevision(scope: string): string {
    assertScope(scope)
    const mem = db.query<{ maxId: number | null; total: number; active: number }, [string]>(
      'SELECT max(id) AS maxId, count(*) AS total, coalesce(sum(active), 0) AS active FROM memories WHERE scope=?',
    ).get(scope)
    const epoch = db.query<{ epoch: number }, [string]>(
      'SELECT epoch FROM generations WHERE scope=?',
    ).get(scope)?.epoch ?? 0
    return `${mem?.maxId ?? 0}:${mem?.total ?? 0}:${mem?.active ?? 0}:${epoch}`
  }

  function list(scope: string, opts: { limit: number; offset: number }): { items: PrivateMemoryItem[]; total: number } {
    assertScope(scope)
    const limit = clampLimit(opts.limit)
    const offset = Number.isInteger(opts.offset) && opts.offset >= 0 ? opts.offset : 0
    const sql = rowSql()
    const total = db.query<{ count: number }, [string]>(
      `SELECT count(*) AS count FROM memories m
       ${sql.joins}
       WHERE m.scope=? AND m.active=1`,
    ).get(scope)?.count ?? 0
    const rows = db.query<MemoryRow, [string, number, number]>(
      `SELECT ${sql.columns}
       FROM memories m
       ${sql.joins}
       WHERE m.scope=? AND m.active=1
       ORDER BY m.id DESC LIMIT ? OFFSET ?`,
    ).all(scope, limit, offset)
    return { items: rows.map(toItem), total }
  }

  function search(scope: string, query: string, opts: { limit: number }): PrivateMemoryItem[] {
    assertScope(scope)
    const fts = sanitizeFtsQuery(query)
    if (!fts) return []
    const limit = clampLimit(opts.limit)
    const sql = rowSql()
    const rows = db.query<MemoryRow, [string, string, number]>(
      `SELECT ${sql.columns}
       FROM memory_fts
       JOIN memories m ON m.id=memory_fts.rowid
       ${sql.joins}
       WHERE memory_fts MATCH ? AND m.scope=? AND m.active=1
       ORDER BY rank, m.id DESC LIMIT ?`,
    ).all(fts, scope, limit)
    return rows.map(toItem)
  }

  function getByFact(scope: string, fact: string): PrivateMemoryItem | undefined {
    assertScope(scope)
    const sql = rowSql()
    const row = db.query<MemoryRow, [string, string]>(
      `SELECT ${sql.columns}
       FROM memories m
       ${sql.joins}
       WHERE m.scope=? AND m.fact=? AND m.active=1`,
    ).get(scope, fact)
    return row ? toItem(row) : undefined
  }

  function resolveByOpaqueIds(scope: string, opaqueIds: readonly string[]): Map<string, PrivateMemoryItem> {
    assertScope(scope)
    const wanted = new Set(opaqueIds.filter((id) => typeof id === 'string' && /^m_[0-9a-f]{10}$/.test(id)))
    const matches = new Map<string, PrivateMemoryItem>()
    if (wanted.size === 0) return matches
    const sql = rowSql()
    const rows = sqlite.query<MemoryRow, [string]>(
      `SELECT ${sql.columns}
       FROM memories m
       ${sql.joins}
       WHERE m.scope=? AND m.active=1`,
    ).all(scope)
    for (const row of rows) {
      const item = toItem(row)
      if (!wanted.has(item.opaqueId)) continue
      if (matches.has(item.opaqueId)) {
        // A truncated ID matching multiple active rows must never resolve.
        matches.delete(item.opaqueId)
        wanted.delete(item.opaqueId)
      } else {
        matches.set(item.opaqueId, item)
      }
    }
    return matches
  }

  function resolveByOpaqueId(scope: string, opaqueId: string): PrivateMemoryItem | undefined {
    return resolveByOpaqueIds(scope, [opaqueId]).get(opaqueId)
  }

  function writeMeta(
    scope: string,
    fact: string,
    kind: MemoryKind,
    epistemic: MemoryEpistemicClass,
    createdAt: number,
    updatedAt: number,
    onConflict: 'overwrite' | 'updatedOnly',
  ): void {
    if (hasEpistemicMeta(db)) {
      if (onConflict === 'overwrite') {
        db.run(
          `INSERT INTO memory_meta(scope, fact, kind, epistemic_class, created_at, updated_at) VALUES(?,?,?,?,?,?)
           ON CONFLICT(scope, fact) DO UPDATE SET kind=excluded.kind, epistemic_class=excluded.epistemic_class,
             updated_at=excluded.updated_at`,
          [scope, fact, kind, epistemic, createdAt, updatedAt],
        )
      } else {
        db.run(
          `INSERT INTO memory_meta(scope, fact, kind, epistemic_class, created_at, updated_at) VALUES(?,?,?,?,?,?)
           ON CONFLICT(scope, fact) DO UPDATE SET updated_at=excluded.updated_at`,
          [scope, fact, kind, epistemic, createdAt, updatedAt],
        )
      }
      return
    }
    const origin = epistemic === 'user_asserted' ? 'explicit-user' : 'verified-project'
    if (onConflict === 'overwrite') {
      db.run(
        `INSERT INTO memory_meta(scope, fact, kind, origin, created_at, updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(scope, fact) DO UPDATE SET kind=excluded.kind, origin=excluded.origin, updated_at=excluded.updated_at`,
        [scope, fact, kind, origin, createdAt, updatedAt],
      )
    } else {
      db.run(
        `INSERT INTO memory_meta(scope, fact, kind, origin, created_at, updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(scope, fact) DO UPDATE SET updated_at=excluded.updated_at`,
        [scope, fact, kind, origin, createdAt, updatedAt],
      )
    }
  }

  function writeClaim(scope: string, fact: string, epistemic: MemoryEpistemicClass, status: ClaimStatus, nowMs: number, manualEdit = false): void {
    if (!hasMemoryClaims(db)) return
    db.run(
      `INSERT INTO memory_claims(scope, fact, status, epistemic_class, typed_key, user_override, recorded_at, last_verified_at)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(scope, fact) DO UPDATE SET status=excluded.status, epistemic_class=excluded.epistemic_class,
         typed_key=COALESCE(excluded.typed_key, memory_claims.typed_key),
         last_verified_at=CASE WHEN excluded.user_override=1 THEN memory_claims.last_verified_at ELSE excluded.last_verified_at END,
         user_override=CASE WHEN excluded.user_override=1 THEN 1
           WHEN excluded.epistemic_class='user_asserted' THEN memory_claims.user_override ELSE 0 END`,
      [scope, fact, status, epistemic, fact === 'runner' || fact === 'manager' ? `claim:${fact}` : null, Number(manualEdit), nowMs,
        manualEdit || epistemic === 'user_asserted' ? null : nowMs],
    )
  }

  function remember(scope: string, input: { kind: MemoryKind; body: string }, nowMs = Date.now()): PrivateMemoryItem {
    assertScope(scope)
    const fact = 'mem:' + randomUUID()
    return runImmediate(() => {
      const result = db.run(
        'INSERT INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,1)',
        [scope, fact, 1, input.body],
      )
      writeMeta(scope, fact, input.kind, 'user_asserted', nowMs, nowMs, 'overwrite')
      writeClaim(scope, fact, 'user_asserted', 'active', nowMs)
      const decision = parseExplicitDecision(input.kind, input.body)
      if (decision) {
        retireConflictingAutomaticFacts(sqlite, scope, decision.fact, decision.value, true)
      }
      return getByFact(scope, fact) ?? {
        id: Number(result.lastInsertRowid),
        opaqueId: deriveOpaqueMemoryId(scope, fact, 1),
        scope,
        fact,
        revision: 1,
        body: input.body,
        kind: input.kind,
        origin: 'explicit-user',
        epistemicClass: 'user_asserted',
        status: 'active',
        typedKey: fact === 'runner' || fact === 'manager' ? `claim:${fact}` : null,
        userOverride: false,
        fingerprint: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      }
    })
  }

  function edit(
    scope: string,
    fact: string,
    body: string,
    nowMs = Date.now(),
    opts?: { redactPrevious?: boolean },
  ): PrivateMemoryItem | undefined {
    assertScope(scope)
    const redactPrevious = opts?.redactPrevious !== false
    return runImmediate(() => {
      const current = getByFact(scope, fact)
      if (!current) return undefined
      const nextRevision = current.revision + 1
      if (redactPrevious) {
        db.exec('PRAGMA secure_delete=ON')
        purgeFactSessionCards(sqlite, scope, fact)
      }
      purgeFactDecisions(sqlite, scope, fact)
      db.run('UPDATE memories SET active=0 WHERE scope=? AND fact=? AND active=1', [scope, fact])
      const result = db.run(
        'INSERT INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,1)',
        [scope, fact, nextRevision, body],
      )
      if (redactPrevious) {
        const newId = Number(result.lastInsertRowid)
        db.run(
          `INSERT OR IGNORE INTO evidence(scope, source, memory)
           SELECT e.scope, e.source, ? FROM evidence e
           JOIN memories m ON m.id=e.memory AND m.scope=e.scope
           WHERE m.scope=? AND m.fact=? AND m.active=0`,
          [newId, scope, fact],
        )
        db.run(
          'DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memories WHERE scope=? AND fact=? AND active=0)',
          [scope, fact],
        )
        db.run('DELETE FROM memories WHERE scope=? AND fact=? AND active=0', [scope, fact])
        purgeFtsShadowTables(sqlite)
      }
      writeMeta(scope, fact, current.kind, current.epistemicClass, current.createdAt || nowMs, nowMs, 'updatedOnly')
      // An owner edit pins the content without changing its provenance or
      // claiming that the edited value has been independently verified.
      writeClaim(scope, fact, current.epistemicClass, current.status === 'conflicted' ? 'active' : current.status, nowMs, true)
      if (current.fact.startsWith('assert:') && current.typedKey) {
        reconcileTypedClaims(sqlite, scope, current.typedKey)
      } else if (current.origin === 'explicit-user') {
        const decision = parseExplicitDecision(current.kind, body)
        if (decision) retireConflictingAutomaticFacts(sqlite, scope, decision.fact, decision.value, true)
      }
      return getByFact(scope, fact)
    })
  }

  function forget(scope: string, fact: string): boolean {
    assertScope(scope)
    const exists = db.query('SELECT 1 FROM memories WHERE scope=? AND fact=? LIMIT 1').get(scope, fact)
    if (!exists) return false
    db.exec('PRAGMA secure_delete=ON')
    purgeFactSessionCards(sqlite, scope, fact)
    purgeFactDecisions(sqlite, scope, fact)
    db.run(
      'INSERT OR IGNORE INTO exclusions SELECT scope, source FROM pending WHERE scope=? AND fact=?',
      [scope, fact],
    )
    db.run(
      'DELETE FROM pending WHERE scope=? AND source IN (SELECT source FROM exclusions WHERE scope=?)',
      [scope, scope],
    )
    db.run(
      `INSERT OR IGNORE INTO exclusions SELECT e.scope, e.source FROM evidence e
       JOIN memories m ON m.id=e.memory WHERE m.scope=? AND m.fact=?`,
      [scope, fact],
    )
    db.run('INSERT OR IGNORE INTO exclusions(scope, source) VALUES(?, ?)', [scope, `fact:${fact}`])
    db.run(
      'DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memories WHERE scope=? AND fact=?)',
      [scope, fact],
    )
    db.run('DELETE FROM memories WHERE scope=? AND fact=?', [scope, fact])
    db.run(
      `DELETE FROM observations WHERE scope=? AND NOT EXISTS
       (SELECT 1 FROM evidence WHERE scope=observations.scope AND source=observations.source)`,
      [scope],
    )
    db.run('DELETE FROM memory_meta WHERE scope=? AND fact=?', [scope, fact])
    if (hasMemoryClaims(db)) db.run('DELETE FROM memory_claims WHERE scope=? AND fact=?', [scope, fact])
    db.run(
      'INSERT INTO generations VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1',
      [scope],
    )
    purgeFtsShadowTables(sqlite)
    return true
  }

  function searchTerms(scope: string, terms: readonly string[], opts: { limit: number }): PrivateMemoryItem[] {
    return searchTermsWithScores(scope, terms, opts).map(({ item }) => item)
  }

  function searchTermsWithScores(scope: string, terms: readonly string[], opts: { limit: number }) {
    assertScope(scope)
    const seen = new Set<string>()
    const safeTerms: string[] = []
    for (const raw of terms) {
      const term = raw.trim().toLowerCase()
      if (!/^[a-z0-9_-]{2,32}$/.test(term) || seen.has(term)) continue
      seen.add(term)
      safeTerms.push(`"${term}"`)
      if (safeTerms.length >= 12) break
    }
    if (safeTerms.length === 0) return []
    const limit = clampLimit(opts.limit)
    const sql = rowSql()
    const rows = sqlite.query<MemoryRow & { bm25_score: number }, [string, string, number]>(
      `SELECT ${sql.columns}, -bm25(memory_fts) AS bm25_score
       FROM memory_fts
       JOIN memories m ON m.id=memory_fts.rowid
       ${sql.joins}
       WHERE memory_fts MATCH ? AND m.scope=? AND m.active=1 ${sql.claimEligible}
       ORDER BY bm25_score DESC, m.id DESC LIMIT ?`,
    ).all(safeTerms.join(' OR '), scope, limit)
    return rows.map((row) => ({ item: toItem(row), bm25Score: row.bm25_score }))
  }

  function nextFactRevision(scope: string, facts: readonly string[]): number {
    assertScope(scope)
    const names = facts.filter((f) => typeof f === 'string' && f.length > 0)
    if (names.length === 0) return 1
    const placeholders = names.map(() => '?').join(',')
    const statement = db.prepare<{ rev: number | null }, string[]>(
      `SELECT max(revision) AS rev FROM memories WHERE scope=? AND fact IN (${placeholders})`,
    )
    try {
      const row = statement.get(scope, ...names)
      return (row?.rev ?? 0) + 1
    } finally {
      statement.finalize()
    }
  }

  let transactionDepth = 0
  let savepointSeq = 0

  function savepoint<T>(fn: () => T): T {
    const name = `novera_sp_${++savepointSeq}`
    db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      db.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO ${name}`)
        db.exec(`RELEASE ${name}`)
      } catch {}
      throw error
    }
  }

  function runImmediate<T>(fn: () => T): T {
    if (typeof db.transaction !== 'function') return fn()
    if (transactionDepth > 0) {
      if (typeof db.exec !== 'function') return fn()
      return savepoint(fn)
    }
    transactionDepth += 1
    try {
      return db.transaction(fn).immediate()
    } finally {
      transactionDepth -= 1
    }
  }

  function rememberStructured(scope: string, input: { typedKey: string; value: string }, nowMs = Date.now()): PrivateMemoryItem {
    const claim = createClaimsStore(sqlite).assertStructuredClaim(scope, input, nowMs)
    return getByFact(scope, claim.fact)!
  }

  return {
    rememberStructured,
    changeStamp,
    scopeRevision,
    list,
    search,
    searchTerms,
    searchTermsWithScores,
    nextFactRevision,
    getByFact,
    resolveByOpaqueId,
    resolveByOpaqueIds,
    remember,
    edit,
    forget,
    runImmediate,
  }
}
