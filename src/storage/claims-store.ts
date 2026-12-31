import { purgeFactSessionCards } from './purge-hygiene.js'
import type { RepoFingerprintResult } from '../claims/fingerprint.js'
import { purgeFactDecisions } from './admission-store.js'
import type { SqliteDb } from './db.js'
import { findExplicitDecision, hasMemoryClaims } from './manual-decisions.js'
import { isValidScope } from './scope.js'
import { deriveOpaqueMemoryId } from './opaque-id.js'
import { CLAIM_STATUSES, type ClaimStatus, type EpistemicClass } from '../claims/state-machine.js'
import type { MemoryKind } from './private-memory.js'
import { validateMemoryBody } from '../privacy/filter.js'

export const TYPED_ASSERTION_KEYS = ['claim:runner', 'claim:manager'] as const
export type ClaimRecord = {
  scope: string; fact: string; opaqueId: string; revision: number; body: string
  status: ClaimStatus; epistemicClass: EpistemicClass; typedKey: string | null
  userOverride: boolean; fingerprint: string | null; recordedAt: number
  validUntil: number | null; lastVerifiedAt: number | null
}

export function normalizeTypedKey(namespace: string, name: string): string {
  const slug = name.trim().toLowerCase().replace(/\s+/g, '_')
  if (!/^[a-z][a-z0-9_]{0,47}$/.test(slug)) throw new Error('Invalid typed key')
  if (namespace === 'claim' && (slug === 'runner' || slug === 'manager')) return `claim:${slug}`
  if (namespace === 'pref' || namespace === 'cfg') return `claim:${namespace}:${slug}`
  throw new Error('Invalid typed key namespace')
}

export const TYPED_KEY_PATTERN = /^claim:(runner|manager|(?:pref|cfg):[a-z][a-z0-9_]{0,47})$/

function assertKey(key: string): void {
  if (!TYPED_KEY_PATTERN.test(key)) throw new Error('Invalid typed key')
}

function invalidate(db: SqliteDb, scope: string, facts: readonly string[]): void {
  for (const fact of facts) purgeFactDecisions(db, scope, fact)
  db.run('INSERT INTO generations VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1', [scope])
}

type TypedRow = { fact: string; body: string; status: string; epistemic_class: string; user_override: number }

function typedRows(db: SqliteDb, scope: string, key: string): TypedRow[] {
  return db.query<TypedRow>(`SELECT c.fact,m.body,c.status,c.epistemic_class,c.user_override
    FROM memory_claims c JOIN memories m ON m.scope=c.scope AND m.fact=c.fact AND m.active=1
    WHERE c.scope=? AND c.typed_key=?`).all(scope, key)
}

/** Called inside the observation or owner-edit transaction. */
export function reconcileTypedClaims(db: SqliteDb, scope: string, key: string): boolean {
  if (!hasMemoryClaims(db)) return false
  const rows = typedRows(db, scope, key)
  const user = rows.find(r => r.fact === `assert:${key}` && r.epistemic_class === 'user_asserted')
  const probe = rows.find(r => r.fact === key.slice(6) && r.epistemic_class === 'verified_observation')
  if (!user || !probe || !['active', 'conflicted'].includes(user.status) ||
      (!['active', 'conflicted'].includes(probe.status) && !(probe.status === 'retired' && user.user_override))) return false
  const label = key.slice(6)
  const readValue = (body: string) => {
    if (!body.startsWith(label + ':') || !validateMemoryBody(body).ok) return undefined
    return body.slice(label.length + 1).trim() || undefined
  }
  const userValue = readValue(user.body)
  const probeValue = readValue(probe.body)
  const agrees = userValue !== undefined && probeValue !== undefined && userValue === probeValue
  const desired = agrees ? ['active', probe.status === 'conflicted' || probe.status === 'retired' ? 'active' : probe.status]
    : user.user_override ? ['active', 'retired'] : ['conflicted', 'conflicted']
  let changed = false
  for (const [i, row] of [user, probe].entries()) {
    if (row.status === desired[i]) continue
    db.run('UPDATE memory_claims SET status=? WHERE scope=? AND fact=?', [desired[i]!, scope, row.fact])
    changed = true
  }
  if (changed) invalidate(db, scope, [user.fact, probe.fact])
  return changed
}

export function reconcileScopeTypedClaims(db: SqliteDb, scope: string): void {
  if (!hasMemoryClaims(db)) return
  const keys = db.query<{ typed_key: string }>('SELECT DISTINCT typed_key FROM memory_claims WHERE scope=? AND typed_key IS NOT NULL').all(scope)
  for (const row of keys) reconcileTypedClaims(db, scope, row.typed_key)
}

export function createClaimsStore(db: SqliteDb) {
  function assertScope(scope: string): void {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function listClaims(scope: string, opts: { statuses?: readonly ClaimStatus[]; limit?: number } = {}): ClaimRecord[] {
    assertScope(scope)
    if (opts.statuses?.some(status => !CLAIM_STATUSES.includes(status))) throw new Error('Invalid status')
    const statuses = opts.statuses
    if (statuses && !statuses.length) return []
    const limit = Number.isInteger(opts.limit) ? Math.min(100, Math.max(1, opts.limit!)) : 50
    const rows = db.query<{ scope: string; fact: string; revision: number; body: string; status: ClaimStatus; epistemic_class: EpistemicClass; typed_key: string | null; user_override: number; fingerprint: string | null; recorded_at: number; valid_until: number | null; last_verified_at: number | null }>(
      `SELECT c.*,m.revision,m.body FROM memory_claims c JOIN memories m ON m.scope=c.scope AND m.fact=c.fact AND m.active=1
       WHERE c.scope=? ${statuses ? `AND c.status IN (${statuses.map(() => '?').join(',')})` : ''}
       ORDER BY (c.status='conflicted') DESC, (c.user_override=1 AND c.fact='assert:' || c.typed_key) DESC,
         c.recorded_at DESC,c.fact LIMIT ?`,
    ).all(scope, ...(statuses ?? []), limit)
    return rows.map(row => ({ scope: row.scope, fact: row.fact, opaqueId: deriveOpaqueMemoryId(row.scope, row.fact, row.revision),
      revision: row.revision, body: row.body, status: row.status, epistemicClass: row.epistemic_class,
      typedKey: row.typed_key, userOverride: row.user_override === 1, fingerprint: row.fingerprint,
      recordedAt: row.recorded_at, validUntil: row.valid_until, lastVerifiedAt: row.last_verified_at }))
  }

  function getClaim(scope: string, fact: string): ClaimRecord {
    const row = db.query<{ scope: string; fact: string; revision: number; body: string; status: ClaimStatus; epistemic_class: EpistemicClass; typed_key: string | null; user_override: number; fingerprint: string | null; recorded_at: number; valid_until: number | null; last_verified_at: number | null }>(
      `SELECT c.*,m.revision,m.body FROM memory_claims c JOIN memories m ON m.scope=c.scope AND m.fact=c.fact AND m.active=1 WHERE c.scope=? AND c.fact=?`,
    ).get(scope, fact)
    if (!row) throw new Error('Claim unavailable')
    return { scope: row.scope, fact: row.fact, opaqueId: deriveOpaqueMemoryId(row.scope, row.fact, row.revision),
      revision: row.revision, body: row.body, status: row.status, epistemicClass: row.epistemic_class,
      typedKey: row.typed_key, userOverride: row.user_override === 1, fingerprint: row.fingerprint,
      recordedAt: row.recorded_at, validUntil: row.valid_until, lastVerifiedAt: row.last_verified_at }
  }

  function assertStructuredClaim(scope: string, input: { typedKey: string; value: string; kind?: MemoryKind; body?: string }, nowMs = Date.now()): ClaimRecord {
    assertScope(scope)
    assertKey(input.typedKey)
    const label = input.typedKey.slice(6)
    const body = `${label}: ${input.value.trim()}`
    if (input.body !== undefined && input.body !== body) throw new Error('Claim body must match its value')
    if (input.kind !== undefined && input.kind !== 'decision' && input.kind !== 'preference') throw new Error('Invalid claim kind')
    if (!validateMemoryBody(body).ok) throw new Error('Invalid claim body')
    const allowed = label === 'runner' ? ['vitest', 'jest', 'pytest', 'bun-test', 'node-test', 'cargo-test', 'go-test']
      : label === 'manager' ? ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'uv', 'poetry'] : undefined
    if (allowed && !allowed.includes(input.value)) throw new Error('Invalid claim value')
    return db.runImmediate(() => {
      const fact = `assert:${input.typedKey}`
      purgeFactSessionCards(db, scope, fact)
      const revision = (db.query<{ rev: number }>('SELECT coalesce(max(revision),0) AS rev FROM memories WHERE scope=? AND fact=?').get(scope, fact)?.rev ?? 0) + 1
      db.run('UPDATE memories SET active=0 WHERE scope=? AND fact=?', [scope, fact])
      db.run('INSERT INTO memories(scope,fact,revision,body,active) VALUES(?,?,?,?,1)', [scope, fact, revision, body])
      db.run(`INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?,?,?,'user_asserted',?,?)
        ON CONFLICT(scope,fact) DO UPDATE SET epistemic_class='user_asserted',kind=excluded.kind,updated_at=excluded.updated_at`, [scope, fact, input.kind ?? 'decision', nowMs, nowMs])
      db.run(`INSERT INTO memory_claims(scope,fact,status,epistemic_class,typed_key,user_override,recorded_at) VALUES(?,?,'active','user_asserted',?,0,?)
        ON CONFLICT(scope,fact) DO UPDATE SET status='active',epistemic_class='user_asserted',typed_key=excluded.typed_key,user_override=0`, [scope, fact, input.typedKey, nowMs])
      reconcileTypedClaims(db, scope, input.typedKey)
      invalidate(db, scope, [fact])
      return getClaim(scope, fact)
    })
  }

  function conflictChoices(scope: string, key: string) {
    assertScope(scope)
    assertKey(key)
    // Select only live alternatives. A retained, inactive claim at the destination
    // is neither a choice nor a reason to block review of the imported side.
    const rows = typedRows(db, scope, key)
    const choices = rows.filter(row => row.status === 'conflicted')
    const user = choices.find(r => r.fact === 'assert:' + key && r.epistemic_class === 'user_asserted')
    const probe = choices.find(r => r.fact === key.slice(6) && r.epistemic_class === 'verified_observation')
    if (rows.some(row => row.status === 'active') || (!user && findExplicitDecision(db, scope, key.slice(6)))) return {}
    return { user, probe }
  }

  function resolveConflict(scope: string, key: string, resolution: 'keep_user' | 'accept_observed'): boolean {
    if (resolution !== 'keep_user' && resolution !== 'accept_observed') throw new Error('Invalid resolution')
    return db.runImmediate(() => {
      const { user, probe } = conflictChoices(scope, key)
      const selected = resolution === 'keep_user' ? user : probe
      if (!selected) return false
      const rows = [user, probe].filter((row): row is TypedRow => !!row)
      for (const row of rows) {
        const chosen = row === selected
        db.run('UPDATE memory_claims SET status=?,user_override=? WHERE scope=? AND fact=?',
          [chosen ? 'active' : 'retired', Number(chosen && row === user), scope, row.fact])
      }
      invalidate(db, scope, rows.map(row => row.fact))
      return true
    })
  }

  function unpinUserOverride(scope: string, key: string): boolean {
    assertScope(scope)
    assertKey(key)
    return db.runImmediate(() => {
      const changed = db.run('UPDATE memory_claims SET user_override=0 WHERE scope=? AND fact=? AND user_override=1', [scope, `assert:${key}`]).changes > 0
      if (changed) {
        db.run(`UPDATE memory_claims SET status='active' WHERE scope=? AND fact=? AND status='retired' AND epistemic_class='verified_observation'`, [scope, key.slice(6)])
        reconcileTypedClaims(db, scope, key)
        invalidate(db, scope, [`assert:${key}`])
      }
      return changed
    })
  }

  function hasConflictedMatches(scope: string, terms: readonly string[]): boolean {
    assertScope(scope)
    const safe = terms.filter(t => /^[a-z0-9_-]{2,32}$/.test(t)).slice(0, 12)
    if (!safe.length) return false
    return !!db.query(`SELECT 1 FROM memory_fts JOIN memories m ON m.id=memory_fts.rowid
      JOIN memory_claims c ON c.scope=m.scope AND c.fact=m.fact
      WHERE memory_fts MATCH ? AND m.scope=? AND m.active=1 AND c.status='conflicted' LIMIT 1`)
      .get(safe.map(t => `"${t}"`).join(' OR '), scope)
  }

  function verifyScopeFingerprints(scope: string, result: RepoFingerprintResult | undefined, nowMs = Date.now()) {
    assertScope(scope)
    const available = !!result && /^[0-9a-f]{64}$/.test(result.fingerprint)
    return db.runImmediate(() => {
      const rows = db.query<{ fact: string; body: string; status: string; epistemic_class: string; typed_key: string | null; user_override: number; fingerprint: string | null; updated_at: number | null }>(
        `SELECT c.*,m.body,mm.updated_at FROM memory_claims c
         JOIN memories m ON m.scope=c.scope AND m.fact=c.fact AND m.active=1
         LEFT JOIN memory_meta mm ON mm.scope=c.scope AND mm.fact=c.fact
         WHERE c.scope=? AND c.epistemic_class IN ('verified_observation','imported') AND c.status IN ('active','suspect')`,
      ).all(scope)
      let markedSuspect = 0
      let reverified = 0
      const changed: string[] = []
      for (const row of rows) {
        let status = row.status
        if (status === 'active' && (!available || row.fingerprint !== result!.fingerprint || row.epistemic_class === 'imported')) {
          status = 'suspect'
          db.run(`UPDATE memory_claims SET status='suspect' WHERE scope=? AND fact=?`, [scope, row.fact])
          markedSuspect++
          changed.push(row.fact)
        }
        if (status !== 'suspect' || !available || row.user_override ||
            (row.epistemic_class === 'verified_observation' && row.updated_at !== 0)) continue
        const fact = row.typed_key === 'claim:runner' ? 'runner' : row.typed_key === 'claim:manager' ? 'manager' : undefined
        const inferred = fact && result!.inferredFacts[fact]
        if (!fact || !inferred) continue
        const manual = findExplicitDecision(db, scope, fact)
        if ((manual && manual.value !== inferred) || row.body.trim() !== `${fact}: ${inferred}`) {
          db.run(`UPDATE memory_claims SET status='retired' WHERE scope=? AND fact=?`, [scope, row.fact])
          changed.push(row.fact)
          continue
        }
        db.run(`UPDATE memory_claims SET status='active',epistemic_class='verified_observation',fingerprint=?,last_verified_at=? WHERE scope=? AND fact=?`,
          [result!.fingerprint, nowMs, scope, row.fact])
        db.run(`UPDATE memory_meta SET epistemic_class='verified_observation',updated_at=0 WHERE scope=? AND fact=?`, [scope, row.fact])
        reverified++
        changed.push(row.fact)
      }
      const before = db.query<{ n: number }>(`SELECT count(*) AS n FROM memory_claims WHERE scope=? AND status='conflicted'`).get(scope)?.n ?? 0
      if (changed.length) {
        reconcileScopeTypedClaims(db, scope)
        invalidate(db, scope, changed)
      }
      const after = db.query<{ n: number }>(`SELECT count(*) AS n FROM memory_claims WHERE scope=? AND status='conflicted'`).get(scope)?.n ?? 0
      return { markedSuspect, reverified, conflicted: Math.max(0, after - before) }
    })
  }

  function reconcileObservationWithAssertions(scope: string, input: { fact: string; typedKey: string; body: string; fingerprint?: string }) {
    assertScope(scope)
    assertKey(input.typedKey)
    return db.runImmediate(() => {
      const before = getClaim(scope, input.fact)
      if (!['active', 'conflicted', 'retired'].includes(before.status)) throw new Error('Observation is not eligible for reconciliation')
      if (before.typedKey !== input.typedKey || before.body !== input.body ||
          before.epistemicClass !== 'verified_observation' ||
          (input.fingerprint !== undefined && input.fingerprint !== before.fingerprint)) throw new Error('Observation changed')
      reconcileTypedClaims(db, scope, input.typedKey)
      const claim = getClaim(scope, input.fact)
      if (!['active', 'conflicted', 'retired'].includes(claim.status)) throw new Error('Observation is not eligible for reconciliation')
      const outcome = claim.status === 'conflicted' ? 'conflicted' : claim.status === 'retired' ? 'overridden_by_user' : 'active'
      return { outcome, claim }
    })
  }

  return { verifyScopeFingerprints, listClaims, reconcileObservationWithAssertions, assertStructuredClaim, conflictChoices, resolveConflict, unpinUserOverride, hasConflictedMatches }
}

export type ClaimsStore = ReturnType<typeof createClaimsStore>
