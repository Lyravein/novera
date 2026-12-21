# Novera 0.1.3-alpha.1b Purge Completeness and Simplified Tombstones Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Guarantee verifiable hard-delete across active and inactive SQLite rows, FTS5 shadow tables, WAL, derived tables, `skills/learned` and `skills/staging`, rotating JSONL logs, and deleted/reverted OpenCode sessions; add snapshot pruning, restore-exclusion tombstones (without DB-resident HMAC), and timestamp-based Doctor artifact warnings.

**Architecture:** Build on `alpha.1a`'s `SqliteDb` interface (`src/storage/db.ts`), `novera_meta`, and `runWithMaintenanceTimeout`. Add Migration v9 (`restore_exclusions`), implement a unified purge engine (`src/storage/purge.ts`) supporting both forget-by-ID and content-scan purge under `PRAGMA secure_delete=ON` + FTS5 `secure-delete`/`rebuild` + `wal_checkpoint(TRUNCATE)` (`wal_truncate_pending` fallback), eliminate raw prompt/compaction prose leakage in `checkpoints`, subscribe to `session.deleted` and `session.revert.committed`, and verify with synthetic purge canaries.

**Tech Stack:** TypeScript ESM (`tsc`, `vite`), Node.js >=22 (`node --test`, `node:sqlite`), Bun `bun:sqlite` at OpenCode runtime, SQLite FTS5 + WAL + STRICT tables, Zod 4, Python 3 integration harness (`tests/health/run.py`).

**Spec:** `docs/superpowers/specs/2026-12-16-novera-0-1x-design.md` (Sections 2, 3, 5.1, 5.2, 5.3, 5.4 `0.1.3-alpha.1b`, 5.5, and 6)
**Prerequisite:** `docs/superpowers/plans/2026-12-16-013-alpha-1a-visibility-and-guardrails.md` (Tasks 1-7 merged; `SqliteDb`, `novera_meta`, `runWithMaintenanceTimeout`, and `scrubOperationalLogs` exist).
**Status:** Tasks 1-4 implemented and committed on main (d6ce38a, d3c3e85, 7d24302, db76f48); Tasks 5-6 remain. Follow-ups noted: wire openStorage() db/purge handler into src/server.ts for server-side purge.content commits, keep or bump OpenCode 2.5.1 pins (tests/health/run.py verified passing against v2.6.4 locally).

## Global Constraints

- Domain modules (`src/storage/`, `src/learning/`, `src/continuity/`, `src/privacy/`, `src/skills/`, `src/diagnostics/`, `src/backup/`) must not import `@opencode/*` or `bun:sqlite` directly in new files; use `SqliteDb` (`src/storage/db.ts`).
- Do NOT store a DB-resident HMAC key or hash closed-enum verified facts into an enumerable HMAC table; tombstones are restore-exclusions (`restore_exclusions` storing normalized `sha256` of purged bodies) plus `last_purge_at` timestamp warnings.
- Restore-exclusions block stale backups during `backup-store.ts` restore only; they must NEVER block explicit future `remember()` or fresh live repo observations.
- Never scan inside historical `.zip` archives or `novera.db.*.db` snapshots during Doctor checks; flag artifacts whose `mtimeMs < last_purge_at` using `lstatSync`.
- Never copy raw prompt text or unredacted LLM compaction prose into `checkpoints` or `sessionTrack`.
- Active DB / FTS5 / WAL / derived / disk / log purge stop criterion: zero leaked bytes across all purge surfaces after a successful `PRAGMA wal_checkpoint(TRUNCATE)` (if `TRUNCATE` returns `busy` due to an active concurrent reader, Doctor must surface `walPending: true` until `TRUNCATE` succeeds).
- Update `docs/ARCHITECTURE.md` when adding `src/storage/purge.ts`.
- All code, comments, docs, diagnostics, and commits in English with zero em dashes (U+2014).

## Review Focus

- **Edit-to-redact leaving stale inactive revisions:** Calling `privateStore.edit(scope, fact, redactedBody)` or `scopedMemory.prepare()` superseding a fact must not leave the redacted old body sitting in `active=0` rows of `memories` or `memory_fts_content`.
- **WAL locked by a second OpenCode window during purge:** When another connection holds a `BEGIN` read transaction during `forget` or content purge, `PRAGMA wal_checkpoint(TRUNCATE)` returns `busy=1`; purge must succeed without crashing, set `wal_truncate_pending='1'` in `novera_meta`, and clear it on the next successful `TRUNCATE`.
- **FTS5 SQLite < 3.44 fallback:** When FTS5 `'secure-delete'` is unsupported by the host SQLite build, FTS5 purge must fall back cleanly to `INSERT INTO memory_fts(memory_fts) VALUES('rebuild')` and leave `memory_fts` integrity valid with zero leaked shadow bytes.
- **Explicit re-remember after purge:** After a memory body is purged and recorded in `restore_exclusions`, restoring an old `.zip` backup containing that text must skip it (`skippedExcluded++`), while an explicit `/novera remember` of the same text must still succeed.
- **Session delete and revert cleanup:** Receiving `session.deleted` or `session.revert.committed` for an owned session must remove session checkpoints, staged compactions, and pending session jobs without touching unrelated sessions' records.

---

### Task 1: Migration v9 (`restore_exclusions`), Snapshot Pruning, and `.partial` Cleanup

**Files:**
- Modify: `src/storage/schema.ts:161-229`
- Modify: `src/storage/index.ts:74-162`
- Modify: `tests/health/run.py:384-880` (update expected `user_version=9` and `novera_migrations` `[1..9]`)
- Test: `tests/health/snapshots-v9.test.js`

**Interfaces:**
- Consumes: `SqliteDb` from `src/storage/db.ts`, `checkSchema` and `runWithMaintenanceTimeout` from `src/storage/index.ts`.
- Produces:
  - `src/storage/schema.ts`: `PURGE_SCHEMA_V9` creating `restore_exclusions(scope TEXT NOT NULL, content_sha256 TEXT NOT NULL, fact TEXT, purged_at INTEGER NOT NULL, PRIMARY KEY(scope, content_sha256)) STRICT`, `V9_SCHEMA_OBJECTS`, and `MIGRATIONS` length `9`.
  - `src/storage/index.ts`: `export function pruneSnapshots(dbFile: string, opts?: { keepPerPrefix?: number }): { removedSnapshots: number; removedPartials: number }` (prunes older `novera.db.v*.db` and `novera.db.pre-restore.*.db` files keeping the newest `keepPerPrefix = 2` per prefix, and removes stale `*.partial` files in `dirname(dbFile)` and `backups/`).

- [x] **Step 1: Write the failing test**

Create `tests/health/snapshots-v9.test.js` verifying:
1. Applying Migration v9 creates `restore_exclusions` (`STRICT`) and passes `checkSchema()` column/PK inspection.
2. `pruneSnapshots(dbFile, { keepPerPrefix: 2 })` keeps the 2 newest `novera.db.v*.db` snapshots and 2 newest `novera.db.pre-restore.*.db` snapshots, deletes older snapshots, deletes `*.partial` leftovers (never deleting symlinks or unrelated files), and reports exact counts.

```js
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { checkSchema, pruneSnapshots } from '../../dist/storage/index.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

test('migration v9 adds restore_exclusions and pruneSnapshots keeps bounded snapshots and removes partials', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  db.exec('PRAGMA application_id=0x4e4f5641; PRAGMA foreign_keys=ON;')
  assert.equal(MIGRATIONS.length, 9)
  for (let i = 0; i < 9; i++) {
    db.exec(MIGRATIONS[i])
    db.run('INSERT INTO novera_migrations VALUES(?, 1000)', [i + 1])
  }
  db.exec('PRAGMA user_version=9')
  assert.equal(checkSchema(shim), 'ok')
  raw.close()

  const dir = mkdtempSync(join(tmpdir(), 'novera-snap-prune-'))
  try {
    const dbFile = join(dir, 'novera.db')
    writeFileSync(dbFile, '')
    const makeSnap = (name, ageSec) => {
      const p = join(dir, name)
      writeFileSync(p, 'snap', { mode: 0o600 })
      const t = new Date(Date.now() - ageSec * 1000)
      utimesSync(p, t, t)
      return p
    }
    const vOld = makeSnap('novera.db.v1.aaa.db', 300)
    const vMid = makeSnap('novera.db.v2.bbb.db', 200)
    const vNew = makeSnap('novera.db.v3.ccc.db', 100)
    const preOld = makeSnap('novera.db.pre-restore.111.db', 300)
    const preMid = makeSnap('novera.db.pre-restore.222.db', 200)
    const preNew = makeSnap('novera.db.pre-restore.333.db', 100)
    const partial = makeSnap('novera.db.v4.ddd.db.partial', 50)

    const res = pruneSnapshots(dbFile, { keepPerPrefix: 2 })
    assert.equal(res.removedSnapshots, 2)
    assert.equal(res.removedPartials, 1)
    assert.equal(existsSync(vOld), false)
    assert.equal(existsSync(preOld), false)
    assert.equal(existsSync(partial), false)
    assert.equal(existsSync(vMid), true)
    assert.equal(existsSync(vNew), true)
    assert.equal(existsSync(preMid), true)
    assert.equal(existsSync(preNew), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/snapshots-v9.test.js`
Expected: FAIL (`MIGRATIONS.length` is 8, `pruneSnapshots` not exported).

- [x] **Step 3: Implement Migration v9, update `checkSchema()`, and add `pruneSnapshots()`**

1. In `src/storage/schema.ts`, add `PURGE_SCHEMA_V9`:
   ```sql
   CREATE TABLE restore_exclusions(
     scope TEXT NOT NULL,
     content_sha256 TEXT NOT NULL,
     fact TEXT,
     purged_at INTEGER NOT NULL,
     PRIMARY KEY(scope, content_sha256)
   ) STRICT;
   ```
   Add `V9_SCHEMA_OBJECTS` and append `PURGE_SCHEMA_V9` to `MIGRATIONS`.
2. In `src/storage/index.ts`:
   - Extend `checkSchema()` for `version === 9` (`V9_SCHEMA_OBJECTS` + `restore_exclusions` columns).
   - Export `pruneSnapshots(dbFile, opts?)` sorting regular non-symlink owner files matching `novera.db.v\d+\..+\.db$` and `novera.db.pre-restore\..+\.db$` by `mtimeMs` descending, unlinking entries past `keepPerPrefix` (default `2`), and unlinking any `*.partial` regular files in `dirname(dbFile)` and `join(dirname(dbFile), 'backups')`. Call `pruneSnapshots(file)` after successful migration inside `openStorage()` and after `preRestoreSnapshot()`.
3. Update `tests/health/run.py` target `PRAGMA user_version` assertions to `9` and `novera_migrations` `[1..9]`.

- [x] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/snapshots-v9.test.js tests/health/schema-v8.test.js`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/storage/schema.ts src/storage/index.ts tests/health/run.py tests/health/snapshots-v9.test.js
git commit -m "feat(alpha1b): add v9 restore_exclusions migration and bounded snapshot pruning"
```

---

### Task 2: SQLite / FTS5 / WAL Purge Hygiene and Inactive Revision Redaction

**Files:**
- Create: `src/storage/purge.ts`
- Modify: `src/storage/private-memory.ts:147-205`
- Modify: `src/storage/memory.ts:45-73`
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/health/purge-sqlite.test.js`

**Interfaces:**
- Consumes: `SqliteDb` (`src/storage/db.ts`), `runWithMaintenanceTimeout` (`src/storage/index.ts`).
- Produces:
  - `src/storage/purge.ts`:
    - `export function normalizeBodyHash(body: string): string` (SHA-256 hex of `body.trim().replace(/\s+/g, ' ')`)
    - `export function purgeFtsShadowTables(db: SqliteDb): { mode: 'secure-delete' | 'rebuild' }`
    - `export function tryTruncateWal(db: SqliteDb): { walPending: boolean }`
    - `export function isWalTruncatePending(db: SqliteDb): boolean`
    - `export function getLastPurgeAt(db: SqliteDb): number`
    - `export function setLastPurgeAt(db: SqliteDb, nowMs: number): void`
  - `src/storage/private-memory.ts`: `edit(scope, fact, body, nowMs?, opts?: { redactPrevious?: boolean })` (defaults `redactPrevious: true` so old `active=0` body rows are deleted/scrubbed instead of persisting in DB); `forget()` scrubs all `memories` revisions and calls `purgeFtsShadowTables` + `tryTruncateWal` when wired or via purge helper.
  - `src/storage/memory.ts`: `prepare()` deletes obsolete inactive `memories` rows (`active=0`) for a superseded `fact` once `evidence` on the superseded row is pruned/reassigned so old verified strings do not linger indefinitely.

- [x] **Step 1: Write the failing test**

Create `tests/health/purge-sqlite.test.js` testing on a file-backed `node:sqlite` WAL database:
1. `privateStore.edit(scope, fact, 'Redacted note', nowMs)` removes the previous `CANARY_BEFORE_EDIT` body from all rows (`active=0` and `active=1`) in `memories` and from `memory_fts_content`.
2. `purgeFtsShadowTables(db)` leaves zero occurrences of deleted canary bytes in `memory_fts_content` / `memory_fts_data` (works both via `'secure-delete'` when supported and via `'rebuild'` fallback).
3. `tryTruncateWal(db)` returns `{ walPending: false }` and clears `novera_meta['wal_truncate_pending']` when unlocked, and returns `{ walPending: true }` + sets `wal_truncate_pending='1'` when a second connection holds an open `BEGIN` read snapshot blocking `wal_checkpoint(TRUNCATE)`.

```js
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { isWalTruncatePending, purgeFtsShadowTables, tryTruncateWal } from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

function makeFileDb(file) {
  const raw = new DatabaseSync(file)
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  return { raw, db: wrapBunDatabase(shim), shim }
}

test('edit redacts prior revisions, FTS5 purge clears shadow tables, and locked WAL reports walPending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-purge-wal-'))
  const file = join(dir, 'test.db')
  const { raw, db, shim } = makeFileDb(file)
  let reader
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
    for (const sql of MIGRATIONS) db.exec(sql)
    const store = createPrivateStore(shim)
    const scope = '11111111-1111-4111-8111-111111111111'
    const item = store.remember(scope, { kind: 'note', body: 'CANARY_EDIT_SECRET_1' }, 1000)
    store.edit(scope, item.fact, 'Safe redacted text', 2000)

    const allBodies = db.query('SELECT body FROM memories WHERE scope=? AND fact=?').all(scope, item.fact).map((r) => r.body)
    assert.deepEqual(allBodies, ['Safe redacted text'])

    // Open a read transaction on a second connection to block wal_checkpoint(TRUNCATE)
    reader = new DatabaseSync(file)
    reader.exec('BEGIN; SELECT count(*) FROM memories;')
    store.forget(scope, item.fact)
    db.exec('PRAGMA secure_delete=ON')
    purgeFtsShadowTables(db)
    const walRes1 = tryTruncateWal(db)
    assert.equal(walRes1.walPending, true)
    assert.equal(isWalTruncatePending(db), true)

    reader.exec('COMMIT')
    reader.close()
    reader = undefined

    const walRes2 = tryTruncateWal(db)
    assert.equal(walRes2.walPending, false)
    assert.equal(isWalTruncatePending(db), false)

    const rawBytes = Buffer.concat([
      readFileSync(file),
      readFileSync(`${file}-wal`),
    ])
    assert.equal(rawBytes.includes('CANARY_EDIT_SECRET_1'), false)
  } finally {
    reader?.close()
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/purge-sqlite.test.js`
Expected: FAIL (`src/storage/purge.ts` missing; `edit()` still keeps `CANARY_EDIT_SECRET_1` as `active=0` row).

- [x] **Step 3: Implement `src/storage/purge.ts` hygiene primitives and fix `edit()` / `memory.ts`**

1. Create `src/storage/purge.ts` accepting `SqliteDb`:
   - `normalizeBodyHash(body)`: SHA-256 hex of `body.trim().replace(/\s+/g, ' ')`.
   - `purgeFtsShadowTables(db)`: attempts `INSERT INTO memory_fts(memory_fts, rank) VALUES('secure-delete', 1)` (if SQLite >= 3.44 supports it without error) and runs `DELETE` or falls back to `INSERT INTO memory_fts(memory_fts) VALUES('rebuild')`.
   - `tryTruncateWal(db)`: runs `const row = db.query<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE)').get()`; if `(row?.busy ?? 1) === 0`, clears `novera_meta['wal_truncate_pending'] = '0'` and returns `{ walPending: false }`; otherwise writes `novera_meta['wal_truncate_pending'] = '1'` and returns `{ walPending: true }`.
   - `isWalTruncatePending(db)`, `getLastPurgeAt(db)`, `setLastPurgeAt(db, nowMs)`.
2. In `src/storage/private-memory.ts`:
   - In `edit(scope, fact, body, nowMs, opts)`: after inserting the new revision (or updating in place when `redactPrevious !== false`), delete prior `active=0` rows for `(scope, fact)` (re-pointing any `evidence` rows to the new revision first if needed so `ON DELETE CASCADE` never drops active provenance, or deleting only `explicit-user` / non-evidence inactive rows) so redacted bodies are never retained in `memories`.
3. In `src/storage/memory.ts`:
   - When `prepare()` supersedes an older revision for a verified `fact`, migrate its `evidence` rows or prune obsolete `active=0` rows if no longer needed (note: keep `evidence` attached to the active row when superseding verified observations so `restore` provenance stays intact while obsolete inactive bodies are deleted).
4. Add `src/storage/purge.ts` to `docs/ARCHITECTURE.md`.

- [x] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/purge-sqlite.test.js tests/health/privacy.test.js`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/storage/purge.ts src/storage/private-memory.ts src/storage/memory.ts docs/ARCHITECTURE.md tests/health/purge-sqlite.test.js
git commit -m "feat(alpha1b): add SQLite/FTS5/WAL purge hygiene and inactive-revision redaction"
```

---

### Task 3: Unified Forget-by-ID and Content-Scan Purge Engine Across Derived Tables, Disk Skills, and Logs

**Files:**
- Modify: `src/storage/purge.ts`
- Modify: `src/skills/publisher.ts:87-143`
- Modify: `src/privacy/memory-actions.ts:228-235`
- Test: `tests/health/purge-scope.test.js`

**Interfaces:**
- Consumes: `scrubOperationalLogs` (`src/diagnostics/logger.ts`), `removePublishedSkill` (`src/skills/publisher.ts`), `runWithMaintenanceTimeout` (`src/storage/index.ts`), `LearningStore` (`src/storage/learning-store.ts`), `SkillStore` (`src/storage/skill-store.ts`).
- Produces:
  - `src/skills/publisher.ts`: `export function removeStagedSkillFiles(skillsRoot: string, scope: string, skillId?: string): number`
  - `src/storage/purge.ts`: `export type PurgeSummary = { deletedMemories: number; deletedCheckpoints: number; deletedEpisodes: number; deletedJobs: number; invalidatedProcedures: number; removedSkills: number; scrubbedLogLines: number; recordedTombstones: number; walPending: boolean }`
  - `src/storage/purge.ts`: `export function purgeByFactId(deps: PurgeDeps, scope: string, fact: string, nowMs?: number): PurgeSummary`
  - `src/storage/purge.ts`: `export function purgeByContentScan(deps: PurgeDeps, scope: string, needle: string, nowMs?: number): PurgeSummary`

- [x] **Step 1: Write the failing test**

Create `tests/health/purge-scope.test.js` seeding a synthetic canary (`PURGE_CANARY_99`) across:
- `memories` (explicit memory),
- `checkpoints` (`goal`, `completed_work`, `memory_refs`),
- `episodes` (`situation`, `recovery`),
- `procedures` + `procedure_evidence` (`title`, `guidance`),
- `learning_jobs` (`payload`),
- `skills` + `skill_versions` (`workflow`, `content`) + disk `skills/learned/<scope>/<id>/SKILL.md` + `skills/staging/<scope>/<id>-v1.md`,
- rotating JSONL ops log.

Assert:
1. `purgeByFactId` removes the memory, records `restore_exclusions`, removes/reconciles derived procedure/skill/checkpoint/job entries referencing its fact/sources, updates `last_purge_at`, rebuilds FTS5, and checkpoints WAL.
2. `purgeByContentScan(deps, scope, 'PURGE_CANARY_99')` removes every remaining occurrence across all SQLite tables (active and inactive), disk `SKILL.md` & staged `.md` files, and JSONL logs, leaving zero bytes of `PURGE_CANARY_99` on disk.

```js
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { configureOperationalLog, logDiagnostic, resetOperationalLogForTests } from '../../dist/diagnostics/logger.js'
import { publishSkillAtomically, stageSkillDraft } from '../../dist/skills/publisher.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { purgeByContentScan, purgeByFactId } from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'

test('purgeByFactId and purgeByContentScan leave zero canary bytes across DB, skills disk, and JSONL logs', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-purge-all-'))
  const dbFile = join(root, 'novera.db')
  const skillsRoot = join(root, 'skills')
  const logDir = join(root, 'logs')
  const raw = new DatabaseSync(dbFile)
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA application_id=0x4e4f5641;')
    for (const sql of MIGRATIONS) db.exec(sql)
    configureOperationalLog({ logDir, version: '0.1.3' })

    const scope = '11111111-1111-4111-8111-111111111111'
    const privateStore = createPrivateStore(shim)
    const continuity = createContinuityStore(shim)
    const learning = createLearningStore(shim)
    const skills = createSkillStore(shim)

    const mem = privateStore.remember(scope, { kind: 'note', body: 'PURGE_CANARY_99 memory' }, 1000)
    continuity.upsertCheckpoint({
      scope, worktree: '/tmp/wt', sessionId: 's1', status: 'open',
      goal: 'PURGE_CANARY_99 goal', currentState: 'active',
      completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [],
      memoryRefs: [mem.fact],
    }, 1000)
    learning.recordEpisode({
      scope, worktree: '/tmp/wt', taskKey: 's1', source: 'src-canary',
      category: 'test-run', situation: 'PURGE_CANARY_99 episode', attempted: 'pytest',
      outcome: 'failed', verified: true,
    }, 1000)
    learning.enqueueJob({
      scope, workKey: 'wk-canary', kind: 'reflect',
      payload: JSON.stringify({ note: 'PURGE_CANARY_99 job' }), scopeGeneration: 0, nowMs: 1000,
    })
    const saved = skills.saveSkillVersion({
      scope, skillId: 'novera-canary-skill', name: 'Canary skill',
      description: 'Test PURGE_CANARY_99 skill', content: '# PURGE_CANARY_99',
      contentHash: 'a'.repeat(64), triggerText: 't', prerequisites: 'p',
      workflow: 'PURGE_CANARY_99 workflow', exceptions: 'e', verification: 'v',
      positiveExamples: ['p'], negativeExamples: ['n'], evidenceRefs: ['src-canary'],
      diffSummary: 'init', activate: true,
    }, 1000)
    const pubPath = publishSkillAtomically(skillsRoot, scope, saved.skill.skillId, '# PURGE_CANARY_99')
    const stagedPath = stageSkillDraft(skillsRoot, scope, saved.skill.skillId, 1, '# PURGE_CANARY_99')
    logDiagnostic('lifecycle', 'canary_evt', undefined, { sessionId: 's1' })

    const res1 = purgeByFactId({ db, privateStore, learning, skills, skillsRoot }, scope, mem.fact, 2000)
    assert.equal(res1.deletedMemories, 1)
    assert.equal(res1.recordedTombstones, 1)

    const res2 = purgeByContentScan({ db, privateStore, learning, skills, skillsRoot }, scope, 'PURGE_CANARY_99', 3000)
    assert.ok(res2.deletedCheckpoints >= 1)
    assert.ok(res2.deletedEpisodes >= 1)
    assert.ok(res2.deletedJobs >= 1)
    assert.ok(res2.removedSkills >= 1)
    assert.equal(existsSync(pubPath), false)
    assert.equal(existsSync(stagedPath), false)

    const dbBytes = Buffer.concat([readFileSync(dbFile), readFileSync(`${dbFile}-wal`)])
    assert.equal(dbBytes.includes('PURGE_CANARY_99'), false)
  } finally {
    resetOperationalLogForTests()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/purge-scope.test.js`
Expected: FAIL (`purgeByFactId` / `purgeByContentScan` / `removeStagedSkillFiles` not exported).

- [x] **Step 3: Implement `purgeByFactId`, `purgeByContentScan`, and `removeStagedSkillFiles`**

1. In `src/skills/publisher.ts`: add `removeStagedSkillFiles(skillsRoot, scope, skillId?)` removing matching `<skillId>-v*.md` (or all `.md` in `skills/staging/<scope>` when `skillId` omitted and `removePublishedSkill` for learned files).
2. In `src/storage/purge.ts`:
   - `purgeByFactId(deps, scope, fact, nowMs)`: inside `runImmediate` with `PRAGMA secure_delete=ON`:
     - Read all `body` rows for `(scope, fact)` from `memories` and insert `normalizeBodyHash(body)` into `restore_exclusions`.
     - Call `privateStore.forget(scope, fact)`, `learning?.onScopeForget(scope, nowMs)`, `skills?.onScopeForget(scope, nowMs)`.
     - Scrub `fact` from `checkpoints.memory_refs` JSON arrays and delete `learning_jobs` referencing forgotten sources (`status = 'cancelled'` rows with matching source/fact deleted outright).
     - Remove any disabled/invalidated `skills` disk files (`removePublishedSkill` + `removeStagedSkillFiles`).
     - Update `novera_meta['last_purge_at']`, call `purgeFtsShadowTables(db)`, and call `tryTruncateWal(db)`.
   - `purgeByContentScan(deps, scope, needle, nowMs)`:
     - Reject empty needle. Inside `runImmediate` with `PRAGMA secure_delete=ON`:
     - Find matching rows across `memories`, `checkpoints`, `episodes`, `procedures`, `learning_jobs`, `skills`, `skill_versions` (using parameterized `LIKE '%' || ? || '%' ESCAPE '\'`, or safe JS substring check over scoped rows so special SQLite LIKE characters cannot misfire).
     - Delete matching `memories` (all revisions via `forget` + `restore_exclusions`), delete matching `checkpoints`, `episodes`, `learning_jobs`, delete/invalidate matching `procedures` + `procedure_evidence`, delete matching `skill_versions` / `skills` and remove disk files in `skills/learned` and `skills/staging`, scrub operational logs (`scrubOperationalLogs(needle)`), set `last_purge_at`, rebuild FTS5, and `tryTruncateWal`.
3. Wire `commitMemoryAction` `'forget'` (`src/privacy/memory-actions.ts`) to invoke `purgeByFactId` when purge dependencies are supplied.

- [x] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/purge-scope.test.js tests/health/purge-sqlite.test.js tests/health/skills.test.js`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/storage/purge.ts src/skills/publisher.ts src/privacy/memory-actions.ts tests/health/purge-scope.test.js
git commit -m "feat(alpha1b): add unified forget-by-ID and content-scan purge across DB, skills disk, and logs"
```

---

### Task 4: Restore-Exclusion Enforcement and Timestamp-Based Doctor Artifact Warnings

**Files:**
- Modify: `src/storage/backup-store.ts:133-245`
- Modify: `src/backup/archive.ts:328-367`
- Modify: `src/storage/purge.ts` (add `listOutdatedArtifacts`, `purgeOutdatedArtifacts`)
- Modify: `src/control/protocol.ts:22-190` (add `purge.artifacts` and `purge.content` preview actions)
- Modify: `src/privacy/memory-actions.ts:22-291`
- Modify: `src/diagnostics/platform.ts:27-94`
- Modify: `src/diagnostics/report.ts:10-110`
- Modify: `src/server.ts:168-240`
- Test: `tests/health/restore-exclusions.test.js`

**Interfaces:**
- Consumes: `normalizeBodyHash`, `getLastPurgeAt`, `isWalTruncatePending` (`src/storage/purge.ts`).
- Produces:
  - `src/storage/backup-store.ts`: `hasExcludedSource(scope, fact, sources, body?)` checks `restore_exclusions` via `normalizeBodyHash(body)` in addition to `exclusions` (`fact:${fact}` / `source`).
  - `src/storage/purge.ts`: `export type OutdatedArtifact = { kind: 'snapshot' | 'backup'; name: string; mtimeMs: number }`
  - `src/storage/purge.ts`: `export function listOutdatedArtifacts(dataDir: string, lastPurgeAt: number): OutdatedArtifact[]` (uses `lstatSync` only, never opens ZIPs or snapshot DBs)
  - `src/storage/purge.ts`: `export function purgeOutdatedArtifacts(dataDir: string, lastPurgeAt: number): { deleted: string[] }`
  - `src/control/protocol.ts` & `src/privacy/memory-actions.ts`: `purge.artifacts` and `purge.content` preview/commit actions.

- [x] **Step 1: Write the failing test**

Create `tests/health/restore-exclusions.test.js` testing:
1. Exporting a memory to ZIP, then purging that memory (`purgeByFactId`), records its normalized `sha256` in `restore_exclusions` and updates `last_purge_at`.
2. Staging/applying restore from that older ZIP skips the purged memory (`skippedExcluded === 1`), while an explicit `privateStore.remember(scope, { kind: 'note', body: sameBody })` still succeeds!
3. `listOutdatedArtifacts(dataDir, lastPurgeAt)` flags `novera.db.v*.db`, `novera.db.pre-restore.*.db`, and `backups/*.zip` with `mtimeMs < lastPurgeAt` without opening any ZIP/DB file, `formatDoctorSummary` displays `; outdated artifacts (N)` when `outdatedArtifactsCount > 0`, and consented `purge.artifacts` commit deletes them.

```js
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { exportScopeToZip, stageRestoreArchive } from '../../dist/backup/archive.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { createApprovalService } from '../../dist/privacy/approvals.js'
import { createBackupStore } from '../../dist/storage/backup-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createGrantStore } from '../../dist/storage/grants.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { listOutdatedArtifacts, purgeByFactId } from '../../dist/storage/purge.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

test('restore_exclusions blocks purged text on restore while allowing fresh remember, and Doctor flags old artifacts by mtime', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novera-rest-excl-'))
  const backupsDir = join(dataDir, 'backups')
  mkdirSync(backupsDir, { recursive: true })
  const raw = new DatabaseSync(join(dataDir, 'novera.db'))
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  try {
    for (const sql of MIGRATIONS) db.exec(sql)
    const scope = '11111111-1111-4111-8111-111111111111'
    const privateStore = createPrivateStore(shim)
    const grants = createGrantStore(shim)
    const snap = join(dataDir, 'novera.db.v7.old.db')
    writeFileSync(snap, 'old-snap', { mode: 0o600 })
    const backupStore = createBackupStore(shim, {
      backupsDir: () => backupsDir,
      preRestoreSnapshot: () => 'novera.db.pre-restore.test.db',
    })

    const secretBody = 'Purged preference text for restore exclusion'
    const mem = privateStore.remember(scope, { kind: 'preference', body: secretBody }, 1000)
    const exported = exportScopeToZip(backupStore, scope, 'project', 1000)
    const zipPath = join(backupsDir, exported.archiveName)
    const oldTime = new Date(10_000)
    utimesSync(zipPath, oldTime, oldTime)
    utimesSync(snap, oldTime, oldTime)

    purgeByFactId({ db, privateStore }, scope, mem.fact, 20_000)

    const staged = stageRestoreArchive(backupStore, scope, exported.archiveName, 'merge')
    assert.equal(staged.ok, true)
    if (staged.ok) {
      assert.equal(staged.staged.summaryCounts.skippedExcluded, 1)
      assert.equal(staged.staged.summaryCounts.toImport, 0)
    }
    const restored = backupStore.applyRestore({ scope, mode: 'merge', records: staged.ok ? staged.staged.records : [] })
    assert.equal(restored.skippedExcluded, 1)
    assert.equal(restored.imported, 0)

    // User can explicitly remember the text again if they change their mind
    const reAdded = privateStore.remember(scope, { kind: 'preference', body: secretBody }, 30_000)
    assert.equal(reAdded.body, secretBody)

    const outdated = listOutdatedArtifacts(dataDir, 20_000)
    assert.equal(outdated.length, 2)
    const doctorLine = formatDoctorSummary({
      finding: 'ok', controls: 'local-only', outdatedArtifactsCount: outdated.length,
    })
    assert.ok(doctorLine.includes('outdated artifacts (2)'))

    const approvals = createApprovalService({ privateStore, grants, backup: backupStore, dataDir })
    approvals.registerChannel('ch-1')
    const viewer = { viewerId: 'owner', channelId: 'ch-1', transport: 'simulated' }
    const prev = approvals.preview(viewer, scope, { type: 'purge.artifacts', scopeKind: 'project' })
    assert.equal(prev.ok, true)
    const committed = approvals.commit(viewer, scope, { planId: prev.data.planId, planHash: prev.data.planHash })
    assert.equal(committed.ok, true)
    assert.equal(existsSync(snap), false)
    assert.equal(existsSync(zipPath), false)
  } finally {
    raw.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/restore-exclusions.test.js`
Expected: FAIL (`listOutdatedArtifacts` not exported, `skippedExcluded` is 0 on content hash, `purge.artifacts` rejected by schema).

- [x] **Step 3: Implement restore-exclusion check, timestamp artifact detector, and consented `purge.artifacts` / `purge.content` actions**

1. In `src/storage/backup-store.ts` and `src/backup/archive.ts`:
   - Update `hasExcludedSource(scope, fact, sources, body?)`: when `body` is supplied, also query `SELECT 1 FROM restore_exclusions WHERE scope=? AND content_sha256=?` with `normalizeBodyHash(body)`. Pass `rec.body` in both `stageRestoreArchive` (`archive.ts:329`) and `applyRestore` (`backup-store.ts:188`).
2. In `src/storage/purge.ts`:
   - Implement `listOutdatedArtifacts(dataDir, lastPurgeAt)` checking `lstatSync` (`isSafeOwnerFileStat`) on `novera.db.v*.db`, `novera.db.pre-restore.*.db`, and `backups/*.zip` where `mtimeMs < lastPurgeAt`.
   - Implement `purgeOutdatedArtifacts(dataDir, lastPurgeAt)` deleting only files returned by `listOutdatedArtifacts`.
3. In `src/control/protocol.ts`, `src/privacy/memory-actions.ts`, `src/privacy/approvals.ts`, `src/diagnostics/platform.ts`, `src/diagnostics/report.ts`, and `src/server.ts`:
   - Add `purge.artifacts` (`{ type: 'purge.artifacts', scopeKind: 'project' }`) and `purge.content` (`{ type: 'purge.content', scopeKind: 'project', query: string }`) to `PreviewAction` and `previewMemoryAction` / `commitMemoryAction`.
   - Surface `outdatedArtifactsCount` in `doctorSummary()` (omitted when 0 so healthy `server.test.js` / `run.py` contracts stay unchanged), `formatDoctorSummary()`, and `buildSanitizedDoctorReport()`.

- [x] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/restore-exclusions.test.js tests/health/privacy.test.js tests/health/backup.test.js tests/health/server.test.js`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/storage/backup-store.ts src/backup/archive.ts src/storage/purge.ts src/control/protocol.ts src/privacy/memory-actions.ts src/privacy/approvals.ts src/diagnostics/platform.ts src/diagnostics/report.ts src/server.ts tests/health/restore-exclusions.test.js
git commit -m "feat(alpha1b): enforce restore_exclusions and add timestamp-based Doctor artifact purge warnings"
```

---

### Task 5: Non-Verbatim Checkpoint Sanitization and `session.deleted` / `session.revert.committed` Purge

**Files:**
- Modify: `src/continuity/checkpoint.ts:144-216`
- Modify: `src/adapters/opencode/lifecycle.ts:170-386`
- Modify: `src/storage/purge.ts` (add `purgeSessionArtifacts`)
- Test: `tests/health/session-purge.test.js`

**Interfaces:**
- Consumes: `buildSearchTerms` (`src/retrieval/query.ts`), `validateMemoryBody` (`src/privacy/filter.ts`), `tryTruncateWal` (`src/storage/purge.ts`).
- Produces:
  - `src/continuity/checkpoint.ts`: `summarizeObjectiveCategories(rawText: string): string` (deterministic non-verbatim category/keyword summary; automated `extractCompactionDraft` and `buildAutomatedCheckpointDraft` never persist verbatim prompt or LLM compaction prose).
  - `src/storage/purge.ts`: `export function purgeSessionArtifacts(db: SqliteDb, scope: string, sessionId: string, opts?: { minTimestampMs?: number }): { deletedCheckpoints: number; cancelledJobs: number; deletedEpisodes: number }`
  - `src/adapters/opencode/lifecycle.ts`: subscribes to `'session.deleted'` and `'session.revert.committed'` inside `ctx.event.subscribe` and purges owned session artifacts.

- [ ] **Step 1: Write the failing test**

Create `tests/health/session-purge.test.js` testing:
1. `extractCompactionDraft` given a user message `"Please deploy the secret internal billing refactor to production using custom flags"` never stores the verbatim prompt sentence in `draft.goal`, producing a sanitized normalized keyword/category summary instead (while manual `sanitizeCheckpointInput` continues accepting user-entered handoffs after `validateMemoryBody`).
2. `attachLifecycleHooks` receiving `{ type: 'session.deleted', data: { sessionID: 's-del' } }` and `{ type: 'session.revert.committed', data: { sessionID: 's-rev', to: 'msg-1' } }` deletes checkpoints, clears `sessionTrack`/`stagedCompactions`, cancels pending `learning_jobs`, and removes session episodes for the affected session while preserving unrelated session `'s-keep'`.

```js
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { extractCompactionDraft } from '../../dist/continuity/checkpoint.js'
import { createContinuityStore } from '../../dist/storage/continuity-store.js'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

test('automated checkpoints do not store verbatim prompt prose and session.deleted / session.revert.committed purge session artifacts', async () => {
  const rawPrompt = 'Please refactor our confidential AcmePayroll module without breaking legacy payroll hooks'
  const draft = extractCompactionDraft(
    [{ role: 'user', content: [{ type: 'text', text: rawPrompt }] }],
    ['runner'],
    'local/model',
  )
  assert.equal(draft.goal.includes(rawPrompt), false)
  assert.ok(draft.goal.length > 0 && draft.goal.length <= 240)

  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  for (const sql of MIGRATIONS) db.exec(sql)

  const scope = { id: '11111111-1111-4111-8111-111111111111', hostProjectId: 'p1', canonicalRoot: '/tmp', directory: '/tmp' }
  const privateStore = createPrivateStore(shim)
  const continuity = createContinuityStore(shim)
  const learning = createLearningStore(shim)

  for (const sid of ['s-del', 's-rev', 's-keep']) {
    continuity.upsertCheckpoint({
      scope: scope.id, worktree: scope.directory, sessionId: sid, status: 'open',
      goal: `Task ${sid}`, currentState: 'active',
      completedWork: [], decisions: [], blockers: [], openTasks: [], nextSteps: [], memoryRefs: [],
    }, 1000)
    learning.recordEpisode({
      scope: scope.id, worktree: scope.directory, taskKey: sid, source: `src-${sid}`,
      category: 'test-run', situation: 'test failed', attempted: 'pytest', outcome: 'failed', verified: true,
    }, 1000)
  }

  const noopReg = async () => ({ async dispose() {} })
  const events = [
    { type: 'session.deleted', data: { sessionID: 's-del' } },
    { type: 'session.revert.committed', data: { sessionID: 's-rev', to: 'msg-0' } },
  ]
  const handle = await attachLifecycleHooks({
    ctx: {
      session: { hook: noopReg, get: async () => ({ location: { directory: '/tmp' } }) },
      tool: { hook: noopReg },
      provider: { get: async () => undefined },
      event: {
        async *subscribe() {
          for (const ev of events) yield ev
          await new Promise((r) => setTimeout(r, 40))
        },
      },
    },
    scope,
    db,
    memory: () => ({ prepare: () => undefined, forget: () => {}, retrieve: () => undefined }),
    privateStore,
    grants: { policyRevision: () => 0, bumpPolicyRevision: () => 0, listActive: () => [], get: () => undefined, create: () => { throw new Error('unused') }, revoke: () => false, canDisclose: () => false },
    continuity,
    learning,
  })

  await new Promise((r) => setTimeout(r, 30))
  assert.equal(continuity.getCheckpointBySession(scope.id, scope.directory, 's-del'), undefined)
  assert.equal(continuity.getCheckpointBySession(scope.id, scope.directory, 's-rev'), undefined)
  assert.ok(continuity.getCheckpointBySession(scope.id, scope.directory, 's-keep'))
  assert.equal(learning.countEpisodes(scope.id), 1)
  await handle.dispose()
  raw.close()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/session-purge.test.js`
Expected: FAIL (`draft.goal` contains raw prompt; `s-del` and `s-rev` checkpoints still exist).

- [ ] **Step 3: Implement non-verbatim checkpoint normalization and `session.deleted` / `session.revert.committed` handlers**

1. In `src/continuity/checkpoint.ts`:
   - Add `summarizeObjectiveKeywords(rawText: string): string` extracting up to 8 normalized non-stopword search terms (`buildSearchTerms`) formatted as `'Session topic: <terms>'` (or `'Continue scoped project task'` if none), so `extractCompactionDraft` never embeds raw user prompt text.
2. In `src/adapters/opencode/lifecycle.ts`:
   - Never copy raw `queryText` into `sessionTrack.goal` or `summaryText` (raw LLM compaction prose) into `checkpoints.current_state`; normalize via `summarizeObjectiveKeywords` and deterministic status labels (`'Session compacted; verify state before continuing'`).
   - Add `'session.deleted'` and `'session.revert.committed'` to `ctx.event.subscribe` `types` array.
   - On `'session.deleted'` (for owned sessions): clear `activeExecutions`, `stagedCompactions`, `sessionTrack`, and call `purgeSessionArtifacts(db, scope.id, ev.data.sessionID)`.
   - On `'session.revert.committed'` (for owned sessions): clear `stagedCompactions` and `sessionTrack` and call `purgeSessionArtifacts(db, scope.id, ev.data.sessionID)`.
3. In `src/storage/purge.ts`:
   - Implement `purgeSessionArtifacts(db, scope, sessionId)` deleting matching `checkpoints`, cancelling/deleting pending `learning_jobs` for `taskKey === sessionId`, deleting matching `episodes` for `task_key === sessionId` (+ `procedure_evidence` reconciliation), and running `tryTruncateWal(db)`.
4. Wire `db` (`wrapBunDatabase(activeDb)`) into `attachLifecycleHooks` in `src/server.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/session-purge.test.js tests/health/continuity.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/continuity/checkpoint.ts src/adapters/opencode/lifecycle.ts src/storage/purge.ts src/server.ts tests/health/session-purge.test.js
git commit -m "feat(alpha1b): stop raw prompt leakage in checkpoints and purge on session delete/revert"
```

---

### Task 6: End-to-End Synthetic Purge Canary Verification and Stop-Criterion Gate

**Files:**
- Create: `tests/health/purge-canary.test.js`
- Modify: `tests/health/run.py:145-151` (verify `logs/` and `skills/` alongside `novera.db*` for zero canary bytes after forget/purge flows)

**Interfaces:**
- Consumes: `openStorage` / `pruneSnapshots` (`src/storage/index.ts`), `purgeByFactId`, `purgeByContentScan`, `listOutdatedArtifacts`, `purgeOutdatedArtifacts`, `tryTruncateWal` (`src/storage/purge.ts`), `exportScopeToZip`, `stageRestoreArchive` (`src/backup/archive.ts`).
- Produces: Comprehensive end-to-end canary verification proving the `0.1.3-alpha.1b` stop criterion passes with zero leaked bytes across every storage, index, WAL, disk, and log surface.

- [ ] **Step 1: Write the failing end-to-end canary suite**

Create `tests/health/purge-canary.test.js` planting unique synthetic canary strings (`SYNTH_CANARY_ALPHA1B_<tag>`) across all 9 vectors (explicit memory, edited-then-redacted memory, verified observation, automated checkpoint, episode, procedure, staged/published `SKILL.md`, job payload, backup ZIP + ops log), exercising both forget-by-ID and content-scan purge, asserting:
- Zero leaked bytes in `novera.db`, `novera.db-wal` (after `tryTruncateWal` returns `walPending === false`), `memory_fts_content`/`memory_fts_data`, `skills/learned`, `skills/staging`, and `logs/novera-ops*.jsonl`.
- Doctor/outdated-artifact check flags the pre-purge ZIP backup and pre-purge snapshot by `mtimeMs < last_purge_at`, `purge.artifacts` removes them, and restore from a preserved external copy skips the purged canary via `restore_exclusions` while a fresh explicit `remember` still succeeds.

- [ ] **Step 2: Run the canary suite and verify any remaining edge cases fail first or pass**

Run: `npm run build && node --test tests/health/purge-canary.test.js`
Expected: PASS once all Tasks 1-5 hooks are cleanly wired (fix any discovered leak before continuing!).

- [ ] **Step 3: Extend `tests/health/run.py` canary checks and run full verification gate**

Update `tests/health/run.py` to also scan `db.parent / 'logs'` and `db.parent / 'skills'` for zero leaked canary bytes (`SENSITIVE_CANARY`, `CANARY_SECRET`, `CANARY_ENV_SECRET`, `CANARY_BACKUP`) and verify `PRAGMA user_version == 9`.

- [ ] **Step 4: Run complete test suite + boundary check**

Run: `npm run build && npm run check:boundaries && node --test tests/health/*.test.js tests/evaluation/*.test.js`
Expected: Build clean, 0 boundary violations, all unit and evaluation tests pass, and `purge-canary.test.js` reports zero leaked bytes. (Also run `python3 tests/health/run.py` in a live OpenCode environment to confirm PTY + migration v9 + canary pass.)

- [ ] **Step 5: Commit**

```bash
git add tests/health/purge-canary.test.js tests/health/run.py
git commit -m "test(alpha1b): add end-to-end synthetic purge canary suite and stop-criterion gate"
```

---

## Self-Review

1. **Spec coverage:**
   - Inactive revision redaction (`edit()` / `memory.ts` / `forget()`): Task 2.
   - Non-verbatim checkpoints / Session Cards (`goal`, `current_state` prose removal): Task 5.
   - `skills/learned` & `skills/staging` `SKILL.md` removal, rotated JSONL log scrubbing, snapshot pruning, `.partial` cleanup: Tasks 1 & 3.
   - Defined purge units (forget-by-ID + content-scan purge): Task 3.
   - `session.deleted` and `session.revert.committed` handlers: Task 5.
   - `PRAGMA secure_delete=ON`, FTS5 `'secure-delete'` probe / `'rebuild'` fallback, `wal_checkpoint(TRUNCATE)` with `wal_truncate_pending` Doctor flag: Task 2.
   - Simplified tombstones (`restore_exclusions` without DB-resident HMAC, `last_purge_at` timestamp Doctor warnings, consented `purge.artifacts` delete, explicit `remember` still allowed): Tasks 1 & 4.
   - End-to-end purge canary stop criterion: Task 6.
2. **Step scan:** Every step specifies exact file paths, signatures, test assertions, commands, and expected outputs without vague placeholders.
3. **Type consistency:** `SqliteDb`, `wrapBunDatabase`, `pruneSnapshots`, `purgeFtsShadowTables`, `tryTruncateWal`, `isWalTruncatePending`, `purgeByFactId`, `purgeByContentScan`, `listOutdatedArtifacts`, `purgeOutdatedArtifacts`, `purgeSessionArtifacts`, `removeStagedSkillFiles` match across Tasks 1-6 and `alpha.1a`.
4. **Review Focus:** All 5 Review Focus items (edit-to-redact, locked WAL `walPending`, FTS5 < 3.44 fallback, restore-exclusion vs explicit re-remember, and session delete/revert) have explicit tests in Tasks 2, 4, and 5.
5. **Proportion:** Concise task steps with signatures and test assertions, proportionate to the spec.
