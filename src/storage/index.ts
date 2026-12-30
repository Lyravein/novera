import { createClaimsStore } from './claims-store.js'
import { createAdmissionTraceStore } from './admission-store.js'
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createBackupStore } from './backup-store.js'
import { logDiagnostic } from '../diagnostics/logger.js'
import { createContinuityStore } from './continuity-store.js'
import {
  ensureOwnerDirectory,
  isSafeOwnerFileStat,
  resolveDataDir,
  syncDirectorySafe,
} from './fs-guard.js'
import { createGrantStore } from './grants.js'
import { createSessionPurge, isWalTruncatePending } from './purge.js'
import { createLearningStore } from './learning-store.js'
import { scopedMemory } from './memory.js'
import { createMetricsStore } from './metrics-store.js'
import { createPrivateStore } from './private-memory.js'
import {
  MIGRATIONS,
  V2_SCHEMA_OBJECTS,
  V3_SCHEMA_OBJECTS,
  V4_SCHEMA_OBJECTS,
  V5_SCHEMA_OBJECTS,
  V6_SCHEMA_OBJECTS,
  V7_SCHEMA_OBJECTS,
  V8_SCHEMA_OBJECTS,
  V9_SCHEMA_OBJECTS,
  V10_SCHEMA_OBJECTS,
  V11_SCHEMA_OBJECTS,
  V11_COLUMN_CHECKS,
  V11_FROZEN_DDL,
  ADMISSION_SCHEMA_V10,
} from './schema.js'
import { wrapBunDatabase, type SqliteDb } from './db.js'
import { createLeaseStore } from './lease-store.js'
import { resolveProjectScope, type ScopeLocationInput } from './scope.js'
import { listRelinkCandidates, relinkProjectScope } from './project-relink.js'
import { createSkillStore } from './skill-store.js'
import { basename, dirname, join } from 'node:path'
import type { Database } from 'bun:sqlite'

type Connection = Database
type DbLike = SqliteDb | Connection
type Finding = 'ok' | 'driver unavailable' | 'path unavailable' | 'database unavailable' |
  'newer schema' | 'invalid schema' | 'FTS5 unavailable' | 'WAL unavailable'

function databasePath() {
  const directory = resolveDataDir()
  const dir = ensureOwnerDirectory(directory, 'Unsafe directory')
  const file = join(directory, 'novera.db')
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (!stat && suffix) continue
    if (!stat || !isSafeOwnerFileStat(stat, { uid: dir.uid })) {
      throw new Error('Unsafe file')
    }
  }
  return file
}

function queryStmt(db: DbLike, sql: string) {
  return (db as SqliteDb).query(sql)
}

function scalar(db: DbLike, sql: string) {
  const statement = queryStmt(db, sql)
  try {
    return Object.values(statement.get() ?? {})[0]
  } finally {
    statement.finalize?.()
  }
}

function checkObjects(db: DbLike, names: readonly string[]): boolean {
  const placeholders = names.map(() => '?').join(',')
  const statement = queryStmt(db, `SELECT count(*) FROM sqlite_schema WHERE name IN (${placeholders})`)
  try {
    const count = Object.values(statement.get(...names) ?? {})[0]
    return count === names.length
  } finally {
    statement.finalize?.()
  }
}

function hasColumns(db: DbLike, table: string, required: readonly string[]): boolean {
  const statement = queryStmt(db, `PRAGMA table_info(${table})`)
  try {
    const rows = statement.all() as Array<{ name?: unknown }>
    const cols = new Set(rows.map((r) => String(r.name ?? '')))
    return required.every((col) => cols.has(col))
  } finally {
    statement.finalize?.()
  }
}

function hasNoColumns(db: DbLike, table: string, forbidden: readonly string[]): boolean {
  const statement = queryStmt(db, `PRAGMA table_info(${table})`)
  try {
    const rows = statement.all() as Array<{ name?: unknown }>
    const cols = new Set(rows.map((r) => String(r.name ?? '')))
    return forbidden.every((col) => !cols.has(col))
  } finally {
    statement.finalize?.()
  }
}

function hasPrimaryKey(db: DbLike, table: string, required: readonly string[]): boolean {
  const statement = queryStmt(db, `PRAGMA table_info(${table})`)
  try {
    const rows = statement.all() as Array<{ name?: unknown; pk?: unknown }>
    const columns = rows
      .filter((r) => Number(r.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((r) => String(r.name ?? ''))
    return columns.length === required.length && required.every((col, i) => columns[i] === col)
  } finally {
    statement.finalize?.()
  }
}

function normalizeSql(sql: string): string {
  return sql
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/ ?, ?/g, ',')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
}

function hasCheckClauses(db: DbLike, table: string, clauses: readonly string[]): boolean {
  const statement = queryStmt(db, "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
  try {
    const row = statement.get(table) as { sql?: unknown } | null | undefined
    if (!row || typeof row.sql !== 'string') return false
    const normalized = normalizeSql(row.sql)
    return clauses.every((clause) => normalized.includes(clause))
  } finally {
    statement.finalize?.()
  }
}

function isStrictTable(db: DbLike, table: string): boolean {
  // PRAGMA table_list (SQLite 3.37+) reports the STRICT flag structurally, so a
  // column or default containing the word "strict" cannot fake a match.
  const statement = queryStmt(db, `PRAGMA table_list('${table.replace(/'/g, "''")}')`)
  try {
    const rows = statement.all() as Array<{ name?: unknown; strict?: unknown }>
    return rows.some((r) => String(r.name ?? '') === table && Number(r.strict) === 1)
  } finally {
    statement.finalize?.()
  }
}

// Only these four objects are created by V10. Match the full definitions, including
// enum literals, index direction, types, keys and cascade, against the frozen DDL.
function checkAdmissionSchema(db: DbLike): boolean {
  if (!checkObjects(db, V10_SCHEMA_OBJECTS)) return false
  const statement = queryStmt(db, 'SELECT sql FROM sqlite_schema WHERE name=?')
  try {
    return ADMISSION_SCHEMA_V10.split(';').filter(sql => sql.trim()).every(sql => {
      const name = sql.trim().split(/\s+/)[2].split('(')[0]
      const row = statement.get(name) as { sql?: string } | undefined
      return row?.sql?.trim() === sql.trim()
    })
  } finally { statement.finalize?.() }
}

export function checkSchema(db: DbLike): Finding {
  const version = Number(scalar(db, 'PRAGMA user_version'))
  if (version > MIGRATIONS.length) return 'newer schema'
  if (version === 0) {
    return scalar(db, 'SELECT count(*) FROM sqlite_schema') === 0 && scalar(db, 'PRAGMA application_id') === 0
      ? 'ok' : 'invalid schema'
  }
  if (version < 0 || scalar(db, 'PRAGMA application_id') !== 0x4e4f5641 ||
      scalar(db, 'SELECT count(*) FROM novera_migrations') !== version ||
      scalar(db, 'SELECT count(*) FROM novera_migrations WHERE version BETWEEN 1 AND ' + version) !== version) return 'invalid schema'
  if (version === 1 && scalar(db, 'SELECT count(*) FROM sqlite_schema') !== 1) return 'invalid schema'
  if (version === 2 && !checkObjects(db, V2_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 3 && !checkObjects(db, V3_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 4 && !checkObjects(db, V4_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 5 && !checkObjects(db, V5_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 6 && !checkObjects(db, V6_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 7 && !checkObjects(db, V7_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 8 && !checkObjects(db, V8_SCHEMA_OBJECTS)) return 'invalid schema'
  if (version === 9 && !checkObjects(db, V9_SCHEMA_OBJECTS)) return 'invalid schema'

  if (version === 10 && !checkAdmissionSchema(db)) return 'invalid schema'
  if (version >= 11) {
    if (!checkObjects(db, V11_SCHEMA_OBJECTS)) return 'invalid schema'
    if (!checkAdmissionSchema(db)) return 'invalid schema'
  }
  if (version >= 2) {
    if (!hasColumns(db, 'memories', ['id', 'scope', 'fact', 'revision', 'body', 'active'])) return 'invalid schema'
    if (!hasCheckClauses(db, 'memories', ['check(active in (0,1))'])) return 'invalid schema'
  }
  if (version >= 11) {
    for (const [table, spec] of Object.entries(V11_COLUMN_CHECKS)) {
      if (!hasColumns(db, table, spec.required)) return 'invalid schema'
      if ('forbidden' in spec && spec.forbidden && !hasNoColumns(db, table, spec.forbidden)) return 'invalid schema'
      if (!hasCheckClauses(db, table, spec.checks)) return 'invalid schema'
    }
    if (!isStrictTable(db, 'memory_claims')) return 'invalid schema'
    if (!hasPrimaryKey(db, 'memory_claims', ['scope', 'fact'])) return 'invalid schema'
    for (const [table, ddl] of Object.entries(V11_FROZEN_DDL)) {
      const statement = queryStmt(db, "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
      try {
        const row = statement.get(table) as { sql?: string } | null | undefined
        if (typeof row?.sql !== 'string') return 'invalid schema'
        const actual = normalizeSql(row.sql).replace(/create table "([a-z_]+)"/, 'create table $1')
        if (actual !== normalizeSql(ddl)) return 'invalid schema'
      } finally {
        statement.finalize?.()
      }
    }
  }
  if (version >= 3 && version < 11) {
    if (!hasColumns(db, 'memory_meta', ['scope', 'fact', 'kind', 'origin', 'created_at', 'updated_at'])) return 'invalid schema'
    if (!hasCheckClauses(db, 'memory_meta', [
      "check(kind in ('fact','preference','decision','procedure','note'))",
      "check(origin in ('verified-project','explicit-user'))",
    ])) return 'invalid schema'
  }
  if (version >= 4) {
    if (!hasColumns(db, 'checkpoints', [
      'id', 'scope', 'worktree', 'session_id', 'revision', 'status', 'goal',
      'current_state', 'completed_work', 'decisions', 'blockers', 'open_tasks',
      'next_steps', 'memory_refs', 'model_id', 'resumed', 'created_at', 'updated_at',
    ])) return 'invalid schema'
    if (!hasCheckClauses(db, 'checkpoints', [
      "check(status in ('open','interrupted','compacted','completed'))",
    ])) return 'invalid schema'
  }
  if (version >= 5) {
    if (!hasColumns(db, 'learning_jobs', [
      'id', 'scope', 'work_key', 'kind', 'payload', 'status', 'attempts',
      'max_attempts', 'lease_owner', 'lease_expires_at', 'scope_generation',
      'last_error_code', 'created_at', 'updated_at',
    ])) return 'invalid schema'
  }
  if (version >= 6) {
    if (!hasColumns(db, 'skill_settings', ['scope', 'evolution_mode', 'updated_at'])) return 'invalid schema'
    if (!hasCheckClauses(db, 'skill_settings', [
      "check(evolution_mode in ('automatic','semi-automatic','manual'))",
    ])) return 'invalid schema'
  }
  if (version >= 8) {
    if (!hasColumns(db, 'novera_meta', ['key', 'value'])) return 'invalid schema'
    if (!hasColumns(db, 'scheduler_leases', ['scope', 'owner', 'expires_at', 'updated_at'])) return 'invalid schema'
  }
  if (version >= 9) {
    if (!hasColumns(db, 'restore_exclusions', ['scope', 'content_sha256', 'fact', 'purged_at'])) return 'invalid schema'
    if (!hasPrimaryKey(db, 'restore_exclusions', ['scope', 'content_sha256'])) return 'invalid schema'
    if (!isStrictTable(db, 'restore_exclusions')) return 'invalid schema'
  }
  return 'ok'
}

export function pruneSnapshots(
  dbFile: string,
  opts: { keepPerPrefix?: number } = {},
): { removedSnapshots: number; removedPartials: number } {
  const keep = Number.isInteger(opts.keepPerPrefix) && (opts.keepPerPrefix as number) >= 0
    ? opts.keepPerPrefix as number
    : 2
  const dir = dirname(dbFile)
  const escaped = basename(dbFile).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`^${escaped}\\.v\\d+\\..+\\.db$`),
    new RegExp(`^${escaped}\\.pre-restore\\..+\\.db$`),
  ]
  const groups: Array<Array<{ file: string; mtimeMs: number }>> = patterns.map(() => [])
  let removedSnapshots = 0
  let removedPartials = 0

  const unlink = (file: string, onRemoved: () => void) => {
    try {
      unlinkSync(file)
      onRemoved()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) continue
    if (entry.endsWith('.partial')) {
      unlink(file, () => removedPartials++)
      continue
    }
    const index = patterns.findIndex((pattern) => pattern.test(entry))
    if (index >= 0) groups[index].push({ file, mtimeMs: stat.mtimeMs })
  }

  for (const group of groups) {
    group.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const { file } of group.slice(keep)) unlink(file, () => removedSnapshots++)
  }

  const backupsDir = join(dir, 'backups')
  // lstat, not stat: a symlinked backups/ must not be followed out of dirname(dbFile).
  const backupsStat = lstatSync(backupsDir, { throwIfNoEntry: false })
  let backupEntries: string[] = []
  if (backupsStat?.isDirectory()) {
    try {
      backupEntries = readdirSync(backupsDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  for (const entry of backupEntries) {
    if (!entry.endsWith('.partial')) continue
    const file = join(backupsDir, entry)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) continue
    unlink(file, () => removedPartials++)
  }

  return { removedSnapshots, removedPartials }
}

export function runWithMaintenanceTimeout<T>(db: DbLike, fn: () => T, timeoutMs = 2000): T {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 2000
  db.exec(`PRAGMA busy_timeout=${safeTimeout}`)
  try {
    return fn()
  } finally {
    try {
      db.exec('PRAGMA busy_timeout=50')
    } catch {
      // Best-effort restore of hot-path busy_timeout=50.
    }
  }
}

function sync(path: string) {
  const fd = openSync(path, process.platform === 'win32' ? 'r+' : 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function backupsDirectory(dbFile: string): string {
  const dir = join(dirname(dbFile), 'backups')
  ensureOwnerDirectory(dir, 'Unsafe backups directory')
  return dir
}

function skillsRootDir(dbFile: string): string {
  const dir = join(dirname(dbFile), 'skills')
  ensureOwnerDirectory(dir, 'Unsafe skills directory')
  return dir
}

// The writer holds BEGIN IMMEDIATE. A separate reader sees all committed WAL pages.
function createSnapshot(Driver: typeof Database, file: string, label: string, expectedVersion: number): string {
  const target = `${file}.${label}.${randomUUID()}.db`
  const temp = target + '.partial'
  closeSync(openSync(temp, 'wx', 0o600))
  try {
    const reader = new Driver(file, { readonly: true })
    try { reader.run('VACUUM INTO ?', [temp]) } finally { reader.close() }
    const copy = new Driver(temp, { readonly: true })
    try {
      if (scalar(copy, 'PRAGMA integrity_check') !== 'ok' || checkSchema(copy) !== 'ok' ||
          scalar(copy, 'PRAGMA user_version') !== expectedVersion) throw new Error('Invalid snapshot')
    } finally { copy.close() }
    sync(temp)
    renameSync(temp, target)
    syncDirectorySafe(dirname(file))
    return basename(target)
  } finally { rmSync(temp, { force: true }) }
}

function initialize(db: Connection, backup: (version: number) => void): Finding {
  db.exec('PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON')
  if (scalar(db, 'PRAGMA foreign_keys') !== 1) return 'database unavailable'
  const initial = checkSchema(db)
  if (initial !== 'ok') return initial
  try {
    db.exec('CREATE VIRTUAL TABLE temp.novera_probe USING fts5(body); DROP TABLE temp.novera_probe')
  } catch {
    return 'FTS5 unavailable'
  }
  if (scalar(db, 'PRAGMA journal_mode=WAL') !== 'wal') return 'WAL unavailable'
  return runWithMaintenanceTimeout(db, () => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const locked = checkSchema(db)
      if (locked !== 'ok') {
        db.exec('ROLLBACK')
        return locked
      }
      let version = Number(scalar(db, 'PRAGMA user_version'))
      if (version && version < MIGRATIONS.length) backup(version)
      while (version < MIGRATIONS.length) {
        db.exec(MIGRATIONS[version++])
        db.exec(`INSERT INTO novera_migrations VALUES (${version}, unixepoch());
          PRAGMA application_id=0x4e4f5641; PRAGMA user_version=${version}`)
      }
      db.exec('COMMIT')
      return 'ok'
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

export async function openStorage() {
  let finding: Finding = 'driver unavailable'
  let db: Connection | undefined
  let file: string | undefined
  let DriverRef: typeof Database | undefined
  function close() {
    db?.close()
    db = undefined
  }
  try {
    const { Database } = await import('bun:sqlite')
    DriverRef = Database
    finding = 'path unavailable'
    file = databasePath()
    finding = 'database unavailable'
    db = new Database(file, { create: false, readwrite: true })
    finding = initialize(db, version => createSnapshot(Database, file!, `v${version}`, version))
    if (finding === 'ok' && file) {
      try {
        pruneSnapshots(file)
      } catch (error) {
        logDiagnostic('storage', 'snapshot_prune_failed', error)
      }
    }
  } catch (error) {
    // Only the coarse stage is safe to expose to shared clients.
    logDiagnostic('storage', finding.replace(/\s+/g, '_'), error)
  }
  if (finding !== 'ok') close()
  const activeDb = db
  const activeFile = file
  const activeDriver = DriverRef
  return {
    finding,
    db: activeDb ? wrapBunDatabase(activeDb) : undefined,
    close,
    memory: activeDb ? scopedMemory(activeDb) : undefined,
    claims: activeDb ? createClaimsStore(wrapBunDatabase(activeDb)) : undefined,
    privateStore: activeDb ? createPrivateStore(activeDb) : undefined,
    grants: activeDb ? createGrantStore(activeDb) : undefined,
    continuity: activeDb ? createContinuityStore(activeDb) : undefined,
    learning: activeDb ? createLearningStore(activeDb) : undefined,
    skills: activeDb ? createSkillStore(activeDb) : undefined,
    admission: activeDb ? createAdmissionTraceStore(wrapBunDatabase(activeDb)) : undefined,
    metrics: activeDb ? createMetricsStore(wrapBunDatabase(activeDb)) : undefined,
    walPending: () => activeDb ? isWalTruncatePending(wrapBunDatabase(activeDb)) : false,
    sessionPurge: activeDb ? createSessionPurge(wrapBunDatabase(activeDb)) : undefined,
    leases: activeDb ? createLeaseStore(wrapBunDatabase(activeDb)) : undefined,
    withMaintenanceTimeout: activeDb
      ? <T>(fn: () => T, timeoutMs?: number) => runWithMaintenanceTimeout(activeDb, fn, timeoutMs)
      : undefined,
    skillsRootDir: activeFile ? () => skillsRootDir(activeFile) : undefined,
    resolveScope: activeDb ? (location?: ScopeLocationInput) => resolveProjectScope(activeDb, location) : undefined,
    listProjects: activeDb ? (currentScopeId: string) => listRelinkCandidates(activeDb, currentScopeId) : undefined,
    relinkScope: activeDb
      ? (input: { fromScopeId: string; toScopeId: string; toWorktree: string; nowMs?: number }) =>
          relinkProjectScope(activeDb, input)
      : undefined,
    backupStore: activeDb && activeFile && activeDriver
      ? createBackupStore(activeDb, {
          backupsDir: () => backupsDirectory(activeFile),
          preRestoreSnapshot: () => {
            const snapshot = createSnapshot(activeDriver, activeFile, 'pre-restore', MIGRATIONS.length)
            try {
              pruneSnapshots(activeFile)
            } catch (error) {
              logDiagnostic('storage', 'snapshot_prune_failed', error)
            }
            return snapshot
          },
        })
      : undefined,
  }
}
