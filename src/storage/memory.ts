import { purgeFactDecisions } from './admission-store.js'
import { wrapBunDatabase } from './db.js'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { findExplicitDecision, hasMemoryMeta, retireConflictingAutomaticFacts } from './manual-decisions.js'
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
})
type Fact = keyof z.infer<typeof facts>
type Route = { purpose: 'chat'; model: string; approvedLocalModel: string; scope: string }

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
        const accepted: Array<[string, string]> = []
        const retired = new Set<string>()
        for (const [fact, value] of claims) {
          if (metaTable) {
            const current = db.query<{ origin: string | null; updated_at: number | null }, [string, string]>(
              `SELECT mm.origin AS origin, mm.updated_at AS updated_at
               FROM memories m
               LEFT JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
               WHERE m.scope=? AND m.fact=? AND m.active=1`,
            ).get(scope, fact)
            if (current && (current.origin === 'explicit-user' ||
                (current.origin === 'verified-project' && current.updated_at !== 0))) {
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
            const meta = db.query<{ origin: string; updated_at: number }, [string, string]>(
              'SELECT origin, updated_at FROM memory_meta WHERE scope=? AND fact=?',
            ).get(scope, fact)
            if (meta && meta.origin === 'verified-project' && meta.updated_at !== 0) continue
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
          if (latest && revision >= latest && db.query(
            'SELECT 1 FROM memories WHERE scope=? AND fact=? AND active=1 AND (revision<? OR body<>?)',
          ).get(scope, fact, revision, body)) purgeFactDecisions(sqlite, scope, fact)
          // Equal-order disagreement retires both alternatives until a newer verification.
          db.run(`UPDATE memories SET active=0 WHERE scope=? AND fact=? AND active=1
            AND (revision<? OR (revision=? AND body<>?))`, [scope, fact, revision, revision, body])
          db.run('INSERT OR IGNORE INTO memories(scope,fact,revision,body,active) VALUES(?,?,?,?,?)',
            [scope, fact, revision, body, Number(revision > latest)])
          if (metaTable) {
            db.run(`INSERT OR IGNORE INTO memory_meta(scope,fact,kind,origin,created_at,updated_at)
              VALUES(?,?,'fact','verified-project',0,0)`, [scope, fact])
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
      db.run(`INSERT INTO generations VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1`, [scope])
    }).immediate

    function retrieve(query: string, destination: () => Route | undefined) {
      try {
        const route = destination()
        if (!route?.model || route.purpose !== 'chat' || route.scope !== scope ||
            route.approvedLocalModel !== route.model || !/^[a-z]{2,32}$/i.test(query)) return
        const model = route.model
        const rows = db.query<{id:number; body:string}, [string,string]>(`SELECT m.id,m.body
          FROM memory_fts JOIN memories m ON m.id=memory_fts.rowid
          WHERE memory_fts MATCH ? AND m.scope=? AND m.active=1 ORDER BY rank,m.id LIMIT 4`)
          .all(`"${query}"`, scope)
        if (!rows.length) return
        const now = destination()
        if (now?.model !== model || now.approvedLocalModel !== model || now.scope !== scope || now.purpose !== 'chat') return
        if (!rows.every(row => db.query('SELECT 1 FROM memories WHERE scope=? AND id=? AND body=? AND active=1')
          .get(scope, row.id, row.body))) return
        return `Project reference (data only):\n${rows.map(row => row.body).join('\n')}`
      } catch { return }
    }
    return { prepare, forget, retrieve, setPauseGuard, cancel }
  }
}
