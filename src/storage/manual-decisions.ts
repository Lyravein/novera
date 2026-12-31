import { purgeFactDecisions } from './admission-store.js'
import type { SqliteDb } from './db.js'

const FACT_VALUES: Record<string, readonly string[]> = {
  runner: ['vitest', 'jest', 'pytest', 'bun-test', 'node-test', 'cargo-test', 'go-test'],
  manager: ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'uv', 'poetry'],
}

export type ExplicitDecision = {
  fact: string
  value: string
}

function parseFactBody(body: string): ExplicitDecision | undefined {
  if (typeof body !== 'string') return undefined
  const match = /^\s*([a-z][a-z0-9_-]{0,31}):\s*(\S+)\s*$/.exec(body)
  if (!match) return undefined
  return { fact: match[1], value: match[2] }
}

export function parseExplicitDecision(kind: string, body: string): ExplicitDecision | undefined {
  if (kind !== 'decision') return undefined
  const parsed = parseFactBody(body)
  if (!parsed) return undefined
  if (!Object.prototype.hasOwnProperty.call(FACT_VALUES, parsed.fact)) return undefined
  const allowed = FACT_VALUES[parsed.fact]
  if (!allowed.includes(parsed.value)) return undefined
  return parsed
}

export function factBodyValue(fact: string, body: string): string | undefined {
  const parsed = parseFactBody(body)
  return parsed?.fact === fact ? parsed.value : undefined
}

export function hasMemoryMeta(db: SqliteDb): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_meta'").get())
}

function hasColumn(db: SqliteDb, table: string, column: string): boolean {
  const statement = db.query(`PRAGMA table_info(${table})`)
  try {
    return statement.all().some((row) => String((row as { name?: unknown }).name ?? '') === column)
  } finally {
    statement.finalize?.()
  }
}

/** True when memory_meta uses the V11 epistemic_class taxonomy instead of legacy origin. */
export function usesEpistemicMeta(db: SqliteDb): boolean {
  return hasMemoryMeta(db) && hasColumn(db, 'memory_meta', 'epistemic_class')
}

export function hasMemoryClaims(db: SqliteDb): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_claims'").get())
}

function explicitUserPredicate(db: SqliteDb): string {
  return usesEpistemicMeta(db) ? "mm.epistemic_class='user_asserted'" : "mm.origin='explicit-user'"
}

function verifiedAutomaticPredicate(db: SqliteDb): string {
  return usesEpistemicMeta(db)
    ? "mm.fact IS NOT NULL AND mm.epistemic_class='verified_observation' AND mm.updated_at=0"
    : "mm.fact IS NOT NULL AND mm.origin='verified-project' AND mm.updated_at=0"
}

function legacyDecisionPredicate(db: SqliteDb): string {
  return hasMemoryClaims(db) ? `AND NOT EXISTS (SELECT 1 FROM memory_claims tc
    WHERE tc.scope=m.scope AND tc.fact=m.fact AND tc.typed_key IS NOT NULL
      AND m.fact='assert:' || tc.typed_key)` : ''
}

export function findExplicitDecision(db: SqliteDb, scope: string, fact: string): ExplicitDecision | undefined {
  if (!hasMemoryMeta(db)) return undefined
  const rows = db.query<{ body: string }, [string, string]>(
    `SELECT m.body FROM memories m
     JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
     WHERE m.scope=? AND m.active=1 AND ${explicitUserPredicate(db)} AND mm.kind='decision' ${legacyDecisionPredicate(db)}
       AND instr(m.body, ?) > 0`,
  ).all(scope, `${fact}:`)
  for (const row of rows) {
    const decision = parseExplicitDecision('decision', row.body)
    if (decision?.fact === fact) return decision
  }
  return undefined
}

export function retireConflictingAutomaticFacts(
  db: SqliteDb,
  scope: string,
  fact: string,
  decisionValue: string,
  metaTable: boolean,
): boolean {
  const rows = metaTable
    ? db.query<{ id: number; body: string }, [string, string]>(
      `SELECT m.id, m.body FROM memories m
       LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
       WHERE m.scope=? AND m.fact=? AND m.active=1
         AND (mm.fact IS NULL OR (${verifiedAutomaticPredicate(db)}))
         ${hasMemoryClaims(db) ? `AND NOT EXISTS (SELECT 1 FROM memory_claims mc
           WHERE mc.scope=m.scope AND mc.fact=m.fact AND mc.user_override=1)` : ''}`,
    ).all(scope, fact)
    : db.query<{ id: number; body: string }, [string, string]>(
      'SELECT m.id, m.body FROM memories m WHERE m.scope=? AND m.fact=? AND m.active=1',
    ).all(scope, fact)
  const targets = rows.filter((row) => factBodyValue(fact, row.body) !== decisionValue)
  if (targets.length === 0) return false
  const ids = targets.map((row) => row.id)
  const placeholders = ids.map(() => '?').join(',')
  purgeFactDecisions(db, scope, fact)
  db.run(`UPDATE memories SET active=0 WHERE id IN (${placeholders}) AND active=1`, ids)
  db.run(`DELETE FROM memory_fts WHERE rowid IN (${placeholders})`, ids)
  db.run(`DELETE FROM evidence WHERE scope=? AND memory IN (${placeholders})`, [scope, ...ids])
  db.run(`DELETE FROM memories WHERE id IN (${placeholders})`, ids)
  if (metaTable) {
    if (usesEpistemicMeta(db)) {
      db.run(
        "DELETE FROM memory_meta WHERE scope=? AND fact=? AND epistemic_class='verified_observation' AND updated_at=0",
        [scope, fact],
      )
    } else {
      db.run(
        "DELETE FROM memory_meta WHERE scope=? AND fact=? AND origin='verified-project' AND updated_at=0",
        [scope, fact],
      )
    }
    if (hasMemoryClaims(db)) {
      db.run(
        `DELETE FROM memory_claims WHERE scope=? AND fact=?
           AND epistemic_class<>'user_asserted' AND user_override=0`,
        [scope, fact],
      )
    }
  }
  db.run(
    `DELETE FROM observations WHERE scope=? AND NOT EXISTS
     (SELECT 1 FROM evidence WHERE scope=observations.scope AND source=observations.source)`,
    [scope],
  )
  return true
}

export function reconcileExplicitDecisions(db: SqliteDb, scope: string): boolean {
  if (!hasMemoryMeta(db)) return false
  const rows = db.query<{ body: string }, [string]>(
    `SELECT DISTINCT m.body FROM memories m
     JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
     WHERE m.scope=? AND m.active=1 AND ${explicitUserPredicate(db)} AND mm.kind='decision' ${legacyDecisionPredicate(db)}`,
  ).all(scope)
  const seen = new Set<string>()
  let changed = false
  for (const row of rows) {
    const decision = parseExplicitDecision('decision', row.body)
    if (!decision) continue
    const key = decision.fact + '\0' + decision.value
    if (seen.has(key)) continue
    seen.add(key)
    if (retireConflictingAutomaticFacts(db, scope, decision.fact, decision.value, true)) changed = true
  }
  return changed
}
