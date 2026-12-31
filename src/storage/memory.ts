import { purgeFactSessionCards } from './purge-hygiene.js'
import { reconcileTypedClaims } from './claims-store.js'
import { purgeFactDecisions } from './admission-store.js'
import { wrapBunDatabase } from './db.js'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import {
  findExplicitDecision,
  hasMemoryClaims,
  hasMemoryMeta,
  retireConflictingAutomaticFacts,
  usesEpistemicMeta,
} from './manual-decisions.js'
import { MEMORY_SCHEMA_V2 } from './schema.js'

export const memorySchema = MEMORY_SCHEMA_V2

// Closed vocabulary for independently verified project facts. No free-form text or user intent.
const facts = z.strictObject({
  runner: z.enum(['vitest', 'jest', 'pytest', 'bun-test', 'node-test', 'cargo-test', 'go-test']).optional(),
  manager: z.enum(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'uv', 'poetry']).optional(),
})
const observation = z.strictObject({
  origin: z.literal('verified-project'), owner: z.uuidv4(), source: z.uuidv4(), task: z.uuidv4(),
  revision: z.int().positive(), facts,
  epistemicClass: z.enum(['verified_observation', 'imported']).optional(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
})
type Fact = keyof z.infer<typeof facts>
type Route = { purpose: 'chat'; model: string; approvedLocalModel: string; scope: string }

const CLAIM_STATUSES = ['candidate', 'active', 'suspect', 'conflicted', 'quarantined', 'invalidated', 'retired', 'archived'] as const
const EPISTEMIC_CLASSES = ['verified_observation', 'user_asserted', 'agent_inferred', 'imported', 'derived'] as const

function claimStatus(value: unknown): string {
  return typeof value === 'string' && (CLAIM_STATUSES as readonly string[]).includes(value) ? value : 'active'
}

function epistemicClass(value: unknown): string {
  return typeof value === 'string' && (EPISTEMIC_CLASSES as readonly string[]).includes(value) ? value : 'verified_observation'
}

/** Claims table is only writable once V11 has landed. */
function briefClaims(db: Database) {
  try {
    return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_claims'").get())
  } catch {
    return false
  }
}

function typedKeyFor(fact: string): string | null {
  return fact === 'runner' || fact === 'manager' ? `claim:${fact}` : null
}

export function scopedMemory(db: Database) {
  const sqlite = wrapBunDatabase(db)
  return (scope: string) => {
    z.uuidv4().parse(scope)
    let pauseGuard: (() => boolean) | undefined
    const epoch = () => db.query<{ epoch: number }, [string]>(
      'SELECT epoch FROM generations WHERE scope=?').get(scope)?.epoch ?? 0

    function setPauseGuard(guard?: () => boolean) {
      pauseGuard = guard
    }

    function cancel(source: string) {
      db.run('DELETE FROM pending WHERE scope=? AND source=?', [scope, source])
    }

    function prepare(input: unknown, isPaused?: () => boolean) {
      const parsed = observation.safeParse(input)
      if (!parsed.success || parsed.data.owner !== scope) return
      const { source, task, revision, facts } = parsed.data
      const incomingEpistemic = parsed.data.epistemicClass ?? 'verified_observation'
      const fingerprint = parsed.data.fingerprint ?? null
      const claims = Object.entries(facts).filter(([, value]) => value !== undefined)
      if (!claims.length) return
      const generation = db.transaction(() => {
        if (db.query('SELECT 1 FROM exclusions WHERE scope=? AND source=?').get(scope, source) ||
            db.query('SELECT 1 FROM observations WHERE scope=? AND source=?').get(scope, source)) return null
        for (const [fact] of claims) {
          db.run('INSERT OR IGNORE INTO pending VALUES(?,?,?)', [scope, source, fact])
        }
        return epoch()
      }).immediate()
      if (generation === null) return () => false
      return db.transaction((cancelCheck?: () => boolean) => {
        if (cancelCheck?.() || isPaused?.() || pauseGuard?.()) {
          cancel(source)
          return false
        }
        if (epoch() !== generation || db.query('SELECT 1 FROM exclusions WHERE scope=? AND source=?')
          .get(scope, source)) return false
        if (db.query('SELECT 1 FROM observations WHERE scope=? AND source=?').get(scope, source)) return false
        const metaTable = hasMemoryMeta(sqlite)
        const epistemic = usesEpistemicMeta(sqlite)
        const claimTable = briefClaims(db)
        const accepted: Array<[string, string]> = []
        const retired = new Set<string>()
        for (const [fact, value] of claims) {
          // A partially restored conflict still needs owner confirmation. A revision
          // tie with no current memory remains eligible for a newer observation.
          if (claimTable && db.query(
            `SELECT 1 FROM memory_claims c WHERE c.scope=? AND (
              (c.fact=? AND c.user_override=1) OR
              (c.typed_key=? AND c.status='conflicted' AND EXISTS (
                SELECT 1 FROM memories m WHERE m.scope=c.scope AND m.fact=c.fact AND m.active=1)))`,
          ).get(scope, fact, typedKeyFor(fact))) continue
          if (metaTable) {
            const current = db.query<{ cls: string | null; updated_at: number | null }, [string, string]>(
              epistemic
                ? `SELECT mm.epistemic_class AS cls, mm.updated_at AS updated_at
                   FROM memories m
                   LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
                   WHERE m.scope=? AND m.fact=? AND m.active=1`
                : `SELECT CASE mm.origin WHEN 'explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END AS cls,
                          mm.updated_at AS updated_at
                   FROM memories m
                   LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
                   WHERE m.scope=? AND m.fact=? AND m.active=1`,
            ).get(scope, fact)
            if (current && (current.cls === 'user_asserted' ||
                (current.cls === 'verified_observation' && current.updated_at !== 0))) {
              continue
            }
          }
          const decision = metaTable ? findExplicitDecision(sqlite, scope, fact) : undefined
          if (decision) {
            if (!retired.has(fact)) {
              retired.add(fact)
              retireConflictingAutomaticFacts(sqlite, scope, fact, decision.value, metaTable)
            }
            continue
          }
          if (metaTable) {
            const meta = epistemic
              ? db.query<{ cls: string; updated_at: number }, [string, string]>(
                'SELECT epistemic_class AS cls, updated_at FROM memory_meta WHERE scope=? AND fact=?',
              ).get(scope, fact)
              : db.query<{ cls: string; updated_at: number }, [string, string]>(
                "SELECT CASE origin WHEN 'explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END AS cls, updated_at FROM memory_meta WHERE scope=? AND fact=?",
              ).get(scope, fact)
            if (meta && (meta.cls === 'user_asserted' || (meta.cls === 'verified_observation' && meta.updated_at !== 0))) continue
          }
          accepted.push([fact, value])
        }
        if (!accepted.length) {
          db.run('DELETE FROM pending WHERE scope=? AND source=?', [scope, source])
          return false
        }
        if (!db.run('INSERT OR IGNORE INTO observations VALUES(?,?,?)', [scope, source, task]).changes) return false
        db.run('DELETE FROM pending WHERE scope=? AND source=?', [scope, source])
        db.exec('PRAGMA secure_delete=ON')
        for (const [fact, value] of accepted) {
          const body = `${fact}: ${value}`
          const latest = db.query<{ revision: number }, [string,string]>(
            'SELECT max(revision) AS revision FROM memories WHERE scope=? AND fact=?').get(scope, fact)?.revision ?? 0
          const tie = Boolean(latest) && revision === latest && Boolean(db.query(
            'SELECT 1 FROM memories WHERE scope=? AND fact=? AND active=1 AND (revision<? OR body<>?)',
          ).get(scope, fact, revision, body))
          if (latest && revision >= latest && db.query(
            'SELECT 1 FROM memories WHERE scope=? AND fact=? AND active=1 AND (revision<? OR body<>?)',
          ).get(scope, fact, revision, body)) purgeFactDecisions(sqlite, scope, fact)
          // Equal-order disagreement retires both alternatives until a newer verification.
          db.run(`UPDATE memories SET active=0 WHERE scope=? AND fact=? AND active=1
            AND (revision<? OR (revision=? AND body<>?))`, [scope, fact, revision, revision, body])
          db.run('INSERT OR IGNORE INTO memories(scope,fact,revision,body,active) VALUES(?,?,?,?,?)',
            [scope, fact, revision, body, Number(revision > latest)])
          // Only the retained revision may update its shared metadata. Older
          // observations can still contribute evidence to the retained memory.
          if (metaTable && revision >= latest) {
            if (epistemic) {
              // Imported timestamps remain archive bookkeeping after verification.
              // Pinned and legacy manual edits are rejected before this write.
              db.run(`INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at)
                VALUES(?,?,'fact',?,0,0)
                ON CONFLICT(scope,fact) DO UPDATE SET epistemic_class=excluded.epistemic_class,
                  updated_at=CASE WHEN memory_meta.epistemic_class='imported'
                    AND excluded.epistemic_class='verified_observation' THEN 0 ELSE memory_meta.updated_at END`,
              [scope, fact, incomingEpistemic])
            } else {
              db.run(`INSERT OR IGNORE INTO memory_meta(scope,fact,kind,origin,created_at,updated_at)
                VALUES(?,?,'fact','verified-project',0,0)`, [scope, fact])
            }
          }
          if (claimTable && revision >= latest) {
            const nextStatus = tie ? 'conflicted' : incomingEpistemic === 'imported' ? 'suspect' : 'active'
            const typedKey = typedKeyFor(fact)
            db.run(
              `INSERT INTO memory_claims(scope,fact,status,epistemic_class,typed_key,user_override,recorded_at,valid_until,last_verified_at,fingerprint)
               VALUES(?,?,?,?,?,0,unixepoch()*1000,NULL,unixepoch()*1000,?)
               ON CONFLICT(scope,fact) DO UPDATE SET status=excluded.status, epistemic_class=excluded.epistemic_class,
                 typed_key=COALESCE(excluded.typed_key, memory_claims.typed_key),
                 fingerprint=COALESCE(excluded.fingerprint, memory_claims.fingerprint),
                 last_verified_at=excluded.last_verified_at,
                 user_override=CASE WHEN excluded.epistemic_class='user_asserted' THEN memory_claims.user_override ELSE 0 END`,
              [scope, fact, nextStatus, incomingEpistemic, typedKey, fingerprint],
            )
          }
          if (claimTable && revision >= latest && typedKeyFor(fact)) {
            reconcileTypedClaims(sqlite, scope, typedKeyFor(fact)!)
          }
          db.run(`INSERT OR IGNORE INTO evidence SELECT scope,?,id FROM memories
            WHERE scope=? AND fact=? AND revision=? AND body=?`, [source, scope, fact, revision, body])
          const active = db.query<{ id: number }, [string, string]>(
            'SELECT id FROM memories WHERE scope=? AND fact=? AND active=1').get(scope, fact)
          if (active) {
            db.run(`INSERT OR IGNORE INTO evidence(scope, source, memory)
              SELECT e.scope, e.source, ? FROM evidence e
              JOIN memories m ON m.id=e.memory AND m.scope=e.scope
              WHERE m.scope=? AND m.fact=? AND m.active=0`, [active.id, scope, fact])
            db.run(`DELETE FROM memory_fts WHERE rowid IN
              (SELECT id FROM memories WHERE scope=? AND fact=? AND active=0)`, [scope, fact])
            db.run('DELETE FROM memories WHERE scope=? AND fact=? AND active=0', [scope, fact])
          }
        }
        return true
      }).immediate
    }

    const forget = db.transaction((fact: Fact) => {
      purgeFactSessionCards(sqlite, scope, fact)
      purgeFactDecisions(sqlite, scope, fact)
      db.run(`INSERT OR IGNORE INTO exclusions SELECT scope,source FROM pending
        WHERE scope=? AND fact=?`, [scope, fact])
      db.run(`DELETE FROM pending WHERE scope=? AND source IN
        (SELECT source FROM exclusions WHERE scope=?)`, [scope, scope])
      db.run(`INSERT OR IGNORE INTO exclusions SELECT e.scope,e.source FROM evidence e
        JOIN memories m ON m.id=e.memory WHERE m.scope=? AND m.fact=?`, [scope, fact])
      db.run('DELETE FROM memories WHERE scope=? AND fact=?', [scope, fact])
      db.run(`DELETE FROM observations WHERE scope=? AND NOT EXISTS
        (SELECT 1 FROM evidence WHERE scope=observations.scope AND source=observations.source)`, [scope])
      if (hasMemoryMeta(sqlite)) db.run('DELETE FROM memory_meta WHERE scope=? AND fact=?', [scope, fact])
      if (hasMemoryClaims(sqlite)) db.run('DELETE FROM memory_claims WHERE scope=? AND fact=?', [scope, fact])
      db.run(`INSERT INTO generations VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1`, [scope])
    }).immediate

    function retrieve(query: string, destination: () => Route | undefined) {
      try {
        const route = destination()
        if (!route?.model || route.purpose !== 'chat' || route.scope !== scope ||
            route.approvedLocalModel !== route.model || !/^[a-z]{2,32}$/i.test(query)) return
        const model = route.model
        const claimTable = briefClaims(db)
        const rows = db.query<{id:number; body:string}, [string,string]>(`SELECT m.id,m.body
          FROM memory_fts JOIN memories m ON m.id=memory_fts.rowid
          ${claimTable ? `LEFT JOIN memory_claims mc ON mc.scope=m.scope AND mc.fact=m.fact` : ''}
          WHERE memory_fts MATCH ? AND m.scope=? AND m.active=1
          ${claimTable ? "AND (mc.fact IS NULL OR mc.status='active')" : ''}
          ORDER BY rank,m.id LIMIT 4`)
          .all(`"${query}"`, scope)
        if (claimTable && rows.length) {
          const current = rows.filter(row => {
            const meta = db.query<{ fact: string }, [string, number]>(
              'SELECT fact FROM memories WHERE scope=? AND id=? AND active=1',
            ).get(scope, row.id)
            if (!meta) return false
            const claim = db.query<{ status: string }, [string, string]>(
              'SELECT status FROM memory_claims WHERE scope=? AND fact=?',
            ).get(scope, meta.fact)
            return !claim || claim.status === 'active'
          })
          rows.splice(0, rows.length, ...current)
          if (!rows.length) return
        }
        if (!rows.length) return
        const now = destination()
        if (now?.model !== model || now.approvedLocalModel !== model || now.scope !== scope || now.purpose !== 'chat') return
        if (!rows.every(row => {
          const current = db.query<{ body: string; fact: string }, [string, number, string]>(
            'SELECT body, fact FROM memories WHERE scope=? AND id=? AND body=? AND active=1',
          ).get(scope, row.id, row.body)
          if (!current) return false
          if (!claimTable) return true
          const claim = db.query<{ status: string }, [string, string]>(
            'SELECT status FROM memory_claims WHERE scope=? AND fact=?',
          ).get(scope, current.fact)
          return !claim || claim.status === 'active'
        })) return
        return `Project reference (data only):\n${rows.map(row => row.body).join('\n')}`
      } catch { return }
    }
    return { prepare, forget, retrieve, setPauseGuard, cancel }
  }
}
