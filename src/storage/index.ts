import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createBackupStore } from './backup-store.js'
import { createContinuityStore } from './continuity-store.js'
import { createGrantStore } from './grants.js'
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
} from './schema.js'
import { resolveProjectScope, type ScopeLocationInput } from './scope.js'
import { listRelinkCandidates, relinkProjectScope } from './project-relink.js'
import { createSkillStore } from './skill-store.js'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { Database } from 'bun:sqlite'

type Connection = Database
type Finding = 'ok' | 'driver unavailable' | 'path unavailable' | 'database unavailable' |
  'newer schema' | 'invalid schema' | 'FTS5 unavailable' | 'WAL unavailable'

function databasePath() {
  const { XDG_DATA_HOME, HOME } = process.env
  const base = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME :
    HOME && isAbsolute(HOME) ? join(HOME, '.local/share') : undefined
  if (!base || process.platform !== 'linux') throw new Error('Unsupported data directory')
  const directory = join(base, 'novera')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dir = lstatSync(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw new Error('Unsafe directory')
  const file = join(directory, 'novera.db')
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (!stat && suffix) continue
    if (!stat?.isFile() || stat.uid !== dir.uid || stat.nlink !== 1 || (stat.mode & 0o077)) {
      throw new Error('Unsafe file')
    }
  }
  return file
}

function scalar(db: Connection, sql: string) {
  const statement = db.prepare(sql)
  try {
    return Object.values(statement.get() ?? {})[0]
  } finally {
    statement.finalize()
  }
}

function checkObjects(db: Connection, names: readonly string[]): boolean {
  const placeholders = names.map(() => '?').join(',')
  const statement = db.prepare(`SELECT count(*) FROM sqlite_schema WHERE name IN (${placeholders})`)
  try {
    const count = Object.values(statement.get(...names) ?? {})[0]
    return count === names.length
  } finally {
    statement.finalize()
  }
}

function checkSchema(db: Connection): Finding {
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
  return 'ok'
}

function sync(path: string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function backupsDirectory(dbFile: string): string {
  const dir = join(dirname(dbFile), 'backups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe backups directory')
  }
  return dir
}

function skillsRootDir(dbFile: string): string {
  const dir = join(dirname(dbFile), 'skills')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe skills directory')
  }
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
    sync(dirname(file))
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
  } catch {
    // Only the coarse stage is safe to expose to shared clients.
  }
  if (finding !== 'ok') close()
  const activeDb = db
  const activeFile = file
  const activeDriver = DriverRef
  return {
    finding,
    close,
    memory: activeDb ? scopedMemory(activeDb) : undefined,
    privateStore: activeDb ? createPrivateStore(activeDb) : undefined,
    grants: activeDb ? createGrantStore(activeDb) : undefined,
    continuity: activeDb ? createContinuityStore(activeDb) : undefined,
    learning: activeDb ? createLearningStore(activeDb) : undefined,
    skills: activeDb ? createSkillStore(activeDb) : undefined,
    metrics: activeDb ? createMetricsStore(activeDb) : undefined,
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
          preRestoreSnapshot: () => createSnapshot(activeDriver, activeFile, 'pre-restore', MIGRATIONS.length),
        })
      : undefined,
  }
}
