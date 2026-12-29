import type { Database, SQLQueryBindings } from 'bun:sqlite'

export type SqliteParam = string | number | bigint | Uint8Array | null

export interface SqliteStatement<
  Row = unknown,
  Params extends readonly SqliteParam[] = readonly SqliteParam[],
> {
  get(...params: Params): Row | null | undefined
  all(...params: Params): Row[]
  finalize?(): void
}

export interface SqliteDb {
  query<
    Row = unknown,
    Params extends readonly SqliteParam[] = readonly SqliteParam[],
  >(sql: string): SqliteStatement<Row, Params>
  prepare<
    Row = unknown,
    Params extends readonly SqliteParam[] = readonly SqliteParam[],
  >(sql: string): SqliteStatement<Row, Params>
  run(
    sql: string,
    params?: readonly SqliteParam[],
  ): { changes: number; lastInsertRowid: number | bigint }
  exec(sql: string): void
  runImmediate<T>(fn: () => T): T
}

/**
 * Wrap a `bun:sqlite` Database instance behind the minimal `SqliteDb` interface
 * so storage and domain modules stay decoupled from driver-specific types.
 */
export function wrapBunDatabase(db: Database): SqliteDb {
  return {
    query<
      Row = unknown,
      Params extends readonly SqliteParam[] = readonly SqliteParam[],
    >(sql: string): SqliteStatement<Row, Params> {
      const stmt = db.query<Row, SQLQueryBindings[]>(sql)
      return {
        get: (...params: Params) => stmt.get(...params),
        all: (...params: Params) => stmt.all(...params),
        ...(typeof stmt.finalize === 'function' ? { finalize: () => stmt.finalize() } : {}),
      }
    },
    prepare<
      Row = unknown,
      Params extends readonly SqliteParam[] = readonly SqliteParam[],
    >(sql: string): SqliteStatement<Row, Params> {
      const stmt = db.prepare<Row, SQLQueryBindings[]>(sql)
      return {
        get: (...params: Params) => stmt.get(...params),
        all: (...params: Params) => stmt.all(...params),
        ...(typeof stmt.finalize === 'function' ? { finalize: () => stmt.finalize() } : {}),
      }
    },
    run(sql: string, params?: readonly SqliteParam[]) {
      const result = params && params.length > 0
        ? db.run(sql, [...params] as SQLQueryBindings[])
        : db.run(sql)
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      }
    },
    exec(sql: string) {
      db.exec(sql)
    },
    runImmediate<T>(fn: () => T): T {
      return db.transaction(fn).immediate()
    },
  }
}
