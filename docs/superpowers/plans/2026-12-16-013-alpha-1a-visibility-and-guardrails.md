# Novera 0.1.3-alpha.1a Visibility and Guardrails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate silent operational failures, add bounded rotating JSONL diagnostics and honest Doctor reporting, sequence `busy_timeout` and per-scope leases for multi-window safety, align macOS/skill-default/reuse-credit guardrails, enforce core decoupling boundaries, and audit live OpenCode 2.5.1 payloads for `0.1.3-alpha.2`.

**Architecture:** Introduce a minimal `SqliteDb` interface (`src/storage/db.ts`) and build boundary script (`scripts/check-boundaries.mjs`) so new storage/diagnostics helpers stay decoupled from `@opencode/*` and `bun:sqlite` specifics. Add an external rotating JSONL operational log (`src/diagnostics/logger.ts`), surface event-stream death and abnormal-exit state in Doctor (`src/rpc.ts`, `src/diagnostics/platform.ts`), add Migration v8 (`novera_meta`, `scheduler_leases`, explicit-row `skill_settings` backfill) with strengthened `checkSchema()`, and add a live OpenCode 2.5.1 payload audit harness feeding `alpha.2`.

**Tech Stack:** TypeScript ESM (`tsc`, `vite`), Node.js >=22 (`node --test`, `node:sqlite` for unit tests), Bun `bun:sqlite` at OpenCode runtime, SQLite WAL + STRICT tables, Zod 4, Python 3 integration harness (`tests/health/run.py`).

**Spec:** `docs/superpowers/specs/2026-12-16-novera-0-1x-design.md` (Sections 2, 3, 5.1, 5.3, 5.4 `0.1.3-alpha.1a`, and 6)

## Global Constraints

- Target OpenCode V2 (`@opencode/plugin@2.5.1`) and `bun:sqlite` at runtime (`engines.node >= 22.0.0`, `engines.bun >= 1.2.0`).
- Zero `@opencode/*` imports in domain modules (`src/storage/`, `src/learning/`, `src/continuity/`, `src/retrieval/`, `src/privacy/`, `src/skills/`, `src/diagnostics/`, `src/integrations/`, `src/backup/`, `src/inference/`, `src/control/`).
- New storage components must code against the minimal `SqliteDb` interface (`src/storage/db.ts`), not import `bun:sqlite` directly.
- Never log raw prompts, memory bodies, file paths, command arguments, stdout/stderr, raw error messages, secrets, memory IDs, low-entropy query tokens, or correlation IDs linking the JSONL operational log to `admission_items`.
- Preserve `PRAGMA busy_timeout=50` on the online hot path during `alpha.1` while hot-path writes still exist; use `PRAGMA busy_timeout=2000` only on maintenance/migration/lease/purge paths.
- Never rebuild `memories`; keep `novera` RPC contract methods strictly `['status', 'doctorSummary']` with optional extended diagnostic fields so healthy-path assertions stay intact.
- Update `docs/ARCHITECTURE.md` whenever modules are added, removed, or change responsibility.
- All code, comments, docs, diagnostics, and commits in English with zero em dashes (U+2014).

## Review Focus

- **Silent stream death vs server readiness:** When `ctx.event.subscribe` throws or ends unexpectedly without `AbortController` abort, `doctorSummary` must report `eventStream: 'dead'` and `formatDoctorSummary` must not claim healthy operation (`server ready` without warning).
- **Same-PID multi-project vs reload:** Two different canonical project directories in the same server PID must both initialize and remain registered, while a second `setup()` on the exact same `(pid, canonicalDirectory)` replaces/cleans up the prior registration cleanly.
- **Per-scope lease isolation:** An active or crashed idle-scheduler lease held by one project scope must never block or starve maintenance/reflection in a different project scope.
- **Explicit-row `semi-automatic` skill migration:** Upgrading an existing v7 database with an existing project scope that had no `skill_settings` row must preserve `'automatic'` via an explicit row, choosing `'automatic'` must persist a row instead of deleting it, and brand-new scopes without a row must default to `'semi-automatic'`.
- **Half-applied schema detection in `checkSchema()`:** A database where `PRAGMA user_version` and table names exist but a required column or `CHECK` constraint is missing or altered must return `'invalid schema'` from `checkSchema()`.

---

### Task 1: Minimal `SqliteDb` Interface and Module Boundary Enforcer

**Files:**
- Create: `src/storage/db.ts`
- Create: `scripts/check-boundaries.mjs`
- Modify: `package.json`
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/health/boundaries.test.js`

**Interfaces:**
- Produces:
  - `src/storage/db.ts`: `export type SqliteParam = string | number | bigint | Uint8Array | null`
  - `src/storage/db.ts`: `export interface SqliteStatement<Row = unknown, Params extends readonly SqliteParam[] = readonly SqliteParam[]> { get(...params: Params): Row | null | undefined; all(...params: Params): Row[]; finalize?(): void }`
  - `src/storage/db.ts`: `export interface SqliteDb { query<Row = unknown, Params extends readonly SqliteParam[] = readonly SqliteParam[]>(sql: string): SqliteStatement<Row, Params>; run(sql: string, params?: readonly SqliteParam[]): { changes: number; lastInsertRowid: number | bigint }; exec(sql: string): void; runImmediate<T>(fn: () => T): T }`
  - `src/storage/db.ts`: `export function wrapBunDatabase(db: Database): SqliteDb`
  - `scripts/check-boundaries.mjs`: CLI exiting 0 when domain boundaries hold and non-zero with offending file/import details on violation.

- [ ] **Step 1: Write the failing test**

Create `tests/health/boundaries.test.js` testing both `wrapBunDatabase` compatibility with a `node:sqlite` `DatabaseSync` test shim and the boundary checker rejecting `@opencode/*` imports in domain directories while allowing them in `src/adapters/`, `src/server.ts`, `src/tui.tsx`, `src/gui.tsx`, `src/rpc.ts`, `src/ui/`, and `src/gui/`.

```js
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { checkImportBoundaries } from '../../scripts/check-boundaries.mjs'
import { wrapBunDatabase } from '../../dist/storage/db.js'

test('wrapBunDatabase exposes SqliteDb query/run/exec/runImmediate contract', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => {
      const stmt = raw.prepare(sql)
      return { get: (...p) => stmt.get(...p), all: (...p) => stmt.all(...p) }
    },
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, {
      immediate: () => {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const res = fn()
          raw.exec('COMMIT')
          return res
        } catch (err) {
          raw.exec('ROLLBACK')
          throw err
        }
      },
    }),
  }
  const db = wrapBunDatabase(shim)
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT')
  const ins = db.runImmediate(() => db.run('INSERT INTO t(name) VALUES(?)', ['alpha']))
  assert.equal(ins.changes, 1)
  assert.equal(db.query('SELECT name FROM t WHERE id=?').get(1)?.name, 'alpha')
  raw.close()
})

test('checkImportBoundaries rejects @opencode imports inside domain modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-bound-'))
  try {
    mkdirSync(join(root, 'src', 'storage'), { recursive: true })
    mkdirSync(join(root, 'src', 'adapters', 'opencode'), { recursive: true })
    writeFileSync(join(root, 'src', 'storage', 'bad.ts'), "import type { Plugin } from '@opencode/plugin'\n")
    writeFileSync(join(root, 'src', 'adapters', 'opencode', 'ok.ts'), "import type { Plugin } from '@opencode/plugin'\n")
    const violations = checkImportBoundaries(root)
    assert.equal(violations.length, 1)
    assert.ok(violations[0].file.endsWith('src/storage/bad.ts'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/health/boundaries.test.js`
Expected: FAIL with module not found (`scripts/check-boundaries.mjs` / `dist/storage/db.js`).

- [ ] **Step 3: Implement `src/storage/db.ts` and `scripts/check-boundaries.mjs`**

1. Create `src/storage/db.ts` exporting `SqliteParam`, `SqliteStatement`, `SqliteDb`, and `wrapBunDatabase(db: Database): SqliteDb` (delegating `query`, `run(sql, params ?? [])`, `exec`, and `runImmediate(fn) => db.transaction(fn).immediate()`).
2. Create `scripts/check-boundaries.mjs` exporting `checkImportBoundaries(repoRoot)` which walks `src/`, checks static `import`/`export ... from` specifiers and dynamic `import(...)`, and flags any `@opencode/` specifier in non-allowed directories (`src/storage/`, `src/learning/`, `src/continuity/`, `src/retrieval/`, `src/privacy/`, `src/skills/`, `src/diagnostics/`, `src/integrations/`, `src/backup/`, `src/inference/`, `src/control/`), plus flags `bun:sqlite` imports in any new `alpha.1a`+ file outside `src/storage/index.ts` and legacy stores listed in an explicit allowlist. When invoked directly as CLI (`import.meta.url`), exit 1 on any violation.
3. Add `"check:boundaries": "node scripts/check-boundaries.mjs"` to `package.json` `scripts`, and append `src/storage/db.ts` to `docs/ARCHITECTURE.md`.
4. Build with `npm run build`.

- [ ] **Step 4: Run test and boundary check to verify they pass**

Run: `npm run build && npm run check:boundaries && node --test tests/health/boundaries.test.js`
Expected: PASS, 0 boundary violations, both unit tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/storage/db.ts scripts/check-boundaries.mjs package.json docs/ARCHITECTURE.md tests/health/boundaries.test.js
git commit -m "feat(alpha1a): add SqliteDb interface and module boundary checker"
```

---

### Task 2: Bounded Rotating JSONL Operational Log and Lifecycle Markers

**Files:**
- Modify: `src/diagnostics/logger.ts:1-30`
- Modify: `src/storage/fs-guard.ts:53-145` (reuse `ensureOwnerDirectory`, `isSafeOwnerFileStat`, `resolveDataDir`)
- Test: `tests/health/logger.test.js`

**Interfaces:**
- Consumes: `ensureOwnerDirectory`, `isSafeOwnerFileStat` from `src/storage/fs-guard.ts`.
- Produces:
  - `export type DiagnosticComponent = 'storage' | 'lifecycle' | 'skills' | 'learning' | 'control' | 'rpc'`
  - `export type OperationalLogEntry = { ts: number; version: string; component: DiagnosticComponent; event: string; errorCode?: string; durationMs?: number; counts?: Record<string, number>; sessionHash?: string }`
  - `export function configureOperationalLog(opts: { logDir: string; version: string; maxFileBytes?: number; maxFiles?: number }): void`
  - `export function resetOperationalLogForTests(): void`
  - `export function hashSessionId(sessionId: string): string` (16-char SHA-256 prefix)
  - `export function logDiagnostic(component: DiagnosticComponent, code: string, error?: unknown, meta?: { durationMs?: number; counts?: Record<string, number>; sessionId?: string }): void`
  - `export function recordLifecycleMarker(marker: 'startup' | 'shutdown_clean', meta?: { pid?: number }): void`
  - `export function readOperationalLogState(): { entries: OperationalLogEntry[]; lastDegraded?: { component: DiagnosticComponent; event: string; errorCode?: string; ts: number }; previousAbnormalExit: boolean }`
  - `export function scrubOperationalLogs(needle: string): number` (rewrites log lines removing/redacting any matching entry; returns scrubbed line count for `alpha.1b`)

- [ ] **Step 1: Write the failing test**

Create `tests/health/logger.test.js` verifying:
1. Rotating JSONL files stay bounded at `maxFiles = 2` and rotate cleanly at `maxFileBytes` (e.g. 1024 bytes in test; default 512 * 1024 in prod) with `0o600` file permissions and `0o700` dir permissions on Linux.
2. Allowed fields only: raw error messages, filesystem paths, memory IDs, and secret substrings passed in `error.message` never appear on disk.
3. Recording `startup` without a preceding `shutdown_clean` after a prior `startup` yields `previousAbnormalExit === true`, whereas `startup` followed by `shutdown_clean` yields `previousAbnormalExit === false` on the next `startup`.
4. `lastDegraded` returns the newest non-info error/degraded event.
5. Symlinked log directory or log file fails closed (no write through symlink, no throw).

```js
import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  configureOperationalLog,
  logDiagnostic,
  readOperationalLogState,
  recordLifecycleMarker,
  resetOperationalLogForTests,
} from '../../dist/diagnostics/logger.js'

test('operational log rotates cleanly, enforces 0600, strips secrets/paths, and detects abnormal exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-opslog-'))
  const logDir = join(dir, 'logs')
  try {
    configureOperationalLog({ logDir, version: '0.1.3', maxFileBytes: 512, maxFiles: 2 })
    recordLifecycleMarker('startup', { pid: 1001 })
    const err = Object.assign(new Error('SECRET_PATH=/home/alice/.local/share/novera.db'), { code: 'EACCES' })
    logDiagnostic('lifecycle', 'event_stream_dead', err, { durationMs: 12, sessionId: 'sess-raw-123' })

    const state1 = readOperationalLogState()
    assert.equal(state1.previousAbnormalExit, false)
    assert.equal(state1.lastDegraded?.component, 'lifecycle')
    assert.equal(state1.lastDegraded?.event, 'event_stream_dead')
    assert.equal(state1.lastDegraded?.errorCode, 'EACCES')

    // Simulate restart without shutdown_clean
    recordLifecycleMarker('startup', { pid: 1002 })
    assert.equal(readOperationalLogState().previousAbnormalExit, true)

    recordLifecycleMarker('shutdown_clean', { pid: 1002 })
    recordLifecycleMarker('startup', { pid: 1003 })
    assert.equal(readOperationalLogState().previousAbnormalExit, false)

    // Force rotation beyond 512 bytes
    for (let i = 0; i < 20; i++) {
      logDiagnostic('storage', 'probe_tick', undefined, { counts: { iter: i } })
    }
    const files = readdirSync(logDir).filter((f) => f.startsWith('novera-ops'))
    assert.ok(files.length <= 2)
    for (const f of files) {
      const full = join(logDir, f)
      if (process.platform !== 'win32') {
        assert.equal(lstatSync(full).mode & 0o777, 0o600)
      }
      const raw = readFileSync(full, 'utf8')
      assert.equal(raw.includes('SECRET_PATH'), false)
      assert.equal(raw.includes('/home/alice'), false)
      assert.equal(raw.includes('sess-raw-123'), false)
    }

    // Symlink target fails closed without throwing
    const symDir = join(dir, 'sym-logs')
    symlinkSync(dir, symDir)
    configureOperationalLog({ logDir: symDir, version: '0.1.3' })
    assert.doesNotThrow(() => logDiagnostic('rpc', 'test_symlink'))
  } finally {
    resetOperationalLogForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/logger.test.js`
Expected: FAIL because `configureOperationalLog` and `readOperationalLogState` are not exported.

- [ ] **Step 3: Implement bounded rotating JSONL logging in `src/diagnostics/logger.ts`**

1. Keep `console.error` sanitized line output when `error` is present or degraded code is emitted (preserving `tests/health/server.test.js:68-69` exact output `[novera] lifecycle: attach_failed (EACCES)`).
2. Add file-backed JSONL logger writing to `join(logDir, 'novera-ops.jsonl')` with rotation to `novera-ops.1.jsonl` when size exceeds `maxFileBytes` (default `512 * 1024`, `maxFiles = 2`), verifying `ensureOwnerDirectory(logDir)` and `isSafeOwnerFileStat` before appending/opening (`openSync(..., 'a', 0o600)`).
3. Enforce strict allowlist serialization of `OperationalLogEntry` (`ts`, `version`, `component`, `event`, optional `errorCode` matching `SAFE_CODE_RE`, optional `durationMs`, optional finite numeric `counts`, optional `sessionHash` via SHA-256 slice). Never emit `error.message`, paths, memory IDs, or cross-store correlation IDs.
4. Implement `recordLifecycleMarker`, `readOperationalLogState` (scanning `novera-ops.1.jsonl` then `novera-ops.jsonl` to determine if the previous `startup` before the latest `startup` lacked a matching `shutdown_clean`, and locating the most recent degraded entry outside `startup`/`shutdown_clean`/`info_*`), and `scrubOperationalLogs`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/logger.test.js tests/health/server.test.js`
Expected: PASS on both `logger.test.js` and existing `server.test.js`.

- [ ] **Step 5: Commit**

```bash
git add src/diagnostics/logger.ts tests/health/logger.test.js
git commit -m "feat(alpha1a): add bounded rotating JSONL operational log and lifecycle markers"
```

---

### Task 3: Silent Failure Elimination and Doctor Event-Stream Health

**Files:**
- Modify: `src/adapters/opencode/lifecycle.ts:170-405`
- Modify: `src/storage/index.ts:164-184`
- Modify: `src/control/server.ts:132-176`
- Modify: `src/rpc.ts:11-26`
- Modify: `src/diagnostics/platform.ts:19-94`
- Modify: `src/server.ts:18-244`
- Test: `tests/health/doctor-stream.test.js`

**Interfaces:**
- Consumes: `configureOperationalLog`, `logDiagnostic`, `readOperationalLogState`, `recordLifecycleMarker` from `src/diagnostics/logger.ts`.
- Produces:
  - `src/adapters/opencode/lifecycle.ts`: `attachLifecycleHooks(...)` return type adds `eventStreamState(): 'active' | 'dead' | 'unavailable'` and `onEventStreamError?: (err: unknown) => void` dependency.
  - `src/rpc.ts`: `doctor` schema adds optional fields `eventStream: z.enum(['active', 'dead', 'unavailable']).optional()`, `lastDegradedCode: z.string().max(64).optional()`, `abnormalExit: z.boolean().optional()`, `walPending: z.boolean().optional()`.
  - `src/diagnostics/platform.ts`: `DoctorSummaryInput` accepts those optional fields and `formatDoctorSummary` emits `; event stream dead`, `; prior abnormal exit`, `; WAL cleanup pending` when present.

- [ ] **Step 1: Write the failing test**

Create `tests/health/doctor-stream.test.js` testing:
1. When `ctx.event.subscribe` throws asynchronously (simulating event-stream death) without `dispose()`, `attachLifecycleHooks` transitions `eventStreamState()` to `'dead'`, invokes `logDiagnostic('lifecycle', 'event_stream_dead', err)`, and `doctor` schema + `formatDoctorSummary` report `event stream dead`.
2. When `storage/index.ts` `openStorage()` fails (e.g., unsafe directory permissions), it emits a sanitized diagnostic code instead of swallowing silently.
3. Healthy `doctorSummary()` without degraded conditions still satisfies `tests/health/server.test.js` exact deep-equality contract.

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { formatDoctorSummary } from '../../dist/diagnostics/platform.js'
import { doctor } from '../../dist/rpc.js'

test('attachLifecycleHooks marks event stream dead on async stream failure and Doctor formats it', async () => {
  const scope = { id: '11111111-1111-4111-8111-111111111111', hostProjectId: 'p1', canonicalRoot: '/tmp', directory: '/tmp' }
  const noopReg = async () => ({ async dispose() {} })
  const errors = []
  const handle = await attachLifecycleHooks({
    ctx: {
      session: { hook: noopReg, get: async () => undefined },
      tool: { hook: noopReg },
      provider: { get: async () => undefined },
      event: {
        async *subscribe() {
          throw Object.assign(new Error('SECRET_STREAM_URL'), { code: 'ECONNRESET' })
        },
      },
    },
    scope,
    memory: () => ({ prepare: () => undefined, forget: () => {}, retrieve: () => undefined }),
    privateStore: {
      scopeRevision: () => '0', list: () => ({ items: [], total: 0 }), search: () => [],
      searchTerms: () => [], nextFactRevision: () => 1, getByFact: () => undefined,
      remember: () => { throw new Error('unused') }, edit: () => undefined, forget: () => false, runImmediate: (fn) => fn(),
    },
    grants: { policyRevision: () => 0, bumpPolicyRevision: () => 0, listActive: () => [], get: () => undefined, create: () => { throw new Error('unused') }, revoke: () => false, canDisclose: () => false },
    onDiagnostic: (component, code, err) => errors.push({ component, code, err }),
  })

  await new Promise((r) => setTimeout(r, 30))
  assert.equal(handle.eventStreamState(), 'dead')
  assert.ok(errors.some((e) => e.component === 'lifecycle' && e.code === 'event_stream_dead'))
  await handle.dispose()

  const parsed = doctor.parse({
    protocol: 1,
    version: '0.1.3',
    server: 'ready',
    storage: 'ready',
    finding: 'ok',
    controls: 'local-only',
    platform: 'linux-x64',
    supportLevel: 'verified',
    controlsReason: 'ok',
    eventStream: 'dead',
    lastDegradedCode: 'lifecycle:event_stream_dead',
    abnormalExit: true,
    walPending: false,
  })
  assert.equal(parsed.eventStream, 'dead')
  const line = formatDoctorSummary(parsed, { localClientAvailable: true })
  assert.ok(line.includes('event stream dead'))
  assert.ok(line.includes('prior abnormal exit'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/doctor-stream.test.js`
Expected: FAIL (`handle.eventStreamState is not a function`).

- [ ] **Step 3: Eliminate silent catches and wire Doctor diagnostics**

1. In `src/adapters/opencode/lifecycle.ts`:
   - Accept optional `onDiagnostic?: (component: 'lifecycle', code: string, error?: unknown) => void` (defaulting to `logDiagnostic`).
   - Replace silent catches in `context`, `compaction`, `execute.after`, per-event loop, and critically the outer `.catch(() => {})` on `ctx.event.subscribe` (`lifecycle.ts:385`): track `let streamState: 'active' | 'dead' | 'unavailable'`. If `!ac.signal.aborted` when the `for await` loop throws OR exits prematurely, set `streamState = 'dead'` and call `emitDiag('lifecycle', 'event_stream_dead', error)`. Expose `eventStreamState: () => streamState`.
2. In `src/storage/index.ts`:
   - In `openStorage()` `catch (error)` (`index.ts:181`), call `logDiagnostic('storage', finding.replace(/\s+/g, '_'), error)` instead of silently ignoring.
3. In `src/control/server.ts`:
   - Replace silent `.catch(() => {})` on `refreshManualSkills()` and `onSkillsChanged()` with `.catch((err) => logDiagnostic('skills', 'refresh_failed', err))` / `logDiagnostic('skills', 'reload_failed', err)`.
4. In `src/rpc.ts` & `src/diagnostics/platform.ts`:
   - Add optional fields `eventStream`, `lastDegradedCode`, `abnormalExit`, `walPending`, `outdatedArtifactsCount` to `doctor` Zod schema in `src/rpc.ts` and `DoctorSummaryInput` in `src/diagnostics/platform.ts`.
   - Update `formatDoctorSummary` in `src/diagnostics/platform.ts` to append `; event stream dead` when `eventStream === 'dead'`, `; prior abnormal exit` when `abnormalExit === true`, `; WAL cleanup pending` when `walPending === true`, and `; last error: <lastDegradedCode>` when present.
5. In `src/server.ts`:
   - Configure operational log (`join(resolveDataDir(), 'logs')`, `manifest.version`) when `resolveDataDir()` succeeds (caught safely if platform unsupported), call `recordLifecycleMarker('startup')` on setup and `recordLifecycleMarker('shutdown_clean')` on `shutdown()`, and in `doctorSummary()` include optional diagnostic fields only when degraded (`eventStream: 'dead'` when dead, `abnormalExit: true` when `previousAbnormalExit`, `lastDegradedCode` when present) so healthy `doctorSummary` stays identical to existing `server.test.js` / `run.py` contracts.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/doctor-stream.test.js tests/health/server.test.js tests/health/windows.test.js`
Expected: PASS on all three test files.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/opencode/lifecycle.ts src/storage/index.ts src/control/server.ts src/rpc.ts src/diagnostics/platform.ts src/server.ts tests/health/doctor-stream.test.js
git commit -m "fix(alpha1a): eliminate silent failures and surface event-stream health in Doctor"
```

---

### Task 4: `busy_timeout` Sequencing, Strengthened `checkSchema()`, and Migration v8

**Files:**
- Modify: `src/storage/schema.ts:161-229`
- Modify: `src/storage/index.ts:54-162`
- Modify: `tests/health/run.py:384-880` (update expected `user_version=8` and `novera_migrations` `[1..8]`)
- Test: `tests/health/schema-v8.test.js`

**Interfaces:**
- Consumes: `SqliteDb` from `src/storage/db.ts`.
- Produces:
  - `src/storage/schema.ts`: `META_AND_LEASES_SCHEMA_V8` (creates `novera_meta`, `scheduler_leases`, and explicit-row `skill_settings` backfill for existing scopes), `V8_SCHEMA_OBJECTS`, and `MIGRATIONS` length `8`.
  - `src/storage/index.ts`: `export function checkSchema(db: SqliteDb | Connection): Finding` (exported for direct verification, inspecting both `sqlite_schema` object names, `PRAGMA table_info` required columns, and `CHECK` constraint clauses in `sqlite_schema.sql`).
  - `src/storage/index.ts`: `export function runWithMaintenanceTimeout<T>(db: SqliteDb | Connection, fn: () => T, timeoutMs?: number): T` (sets `PRAGMA busy_timeout=2000` only for maintenance/migration/purge and restores `PRAGMA busy_timeout=50` in `finally`).

- [ ] **Step 1: Write the failing test**

Create `tests/health/schema-v8.test.js` using `node:sqlite` + `wrapBunDatabase` shim to verify:
1. Applying `MIGRATIONS[0..7]` upgrades a v7 database with an existing project in `projects` (and no row in `skill_settings`) to v8, inserting an explicit `'automatic'` row in `skill_settings` for that existing scope so existing users are not silently flipped.
2. `checkSchema()` returns `'invalid schema'` when a table name exists in `sqlite_schema` (e.g. `memory_meta`) but is missing an expected column or `CHECK` constraint (simulating a half-applied rebuild).
3. `runWithMaintenanceTimeout()` sets `PRAGMA busy_timeout` to `2000` inside `fn` and restores `50` afterward (even if `fn` throws).

```js
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { checkSchema, runWithMaintenanceTimeout } from '../../dist/storage/index.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

test('migration v8 backfills explicit automatic skill_settings, checkSchema inspects columns/CHECKs, and timeout restores busy_timeout=50', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  db.exec('PRAGMA application_id=0x4e4f5641; PRAGMA foreign_keys=ON;')
  for (let i = 0; i < 7; i++) {
    db.exec(MIGRATIONS[i])
    db.run('INSERT INTO novera_migrations VALUES(?, 1000)', [i + 1])
  }
  db.exec('PRAGMA user_version=7')
  db.run(
    "INSERT INTO projects(id, host_project_id, canonical_root, directory, created_at) VALUES('11111111-1111-4111-8111-111111111111','h1','/tmp/a','/tmp/a',1000)",
  )

  // Apply v8
  assert.equal(MIGRATIONS.length, 8)
  db.exec(MIGRATIONS[7])
  db.run('INSERT INTO novera_migrations VALUES(8, 2000)')
  db.exec('PRAGMA user_version=8')

  assert.equal(checkSchema(shim), 'ok')
  const row = db.query("SELECT evolution_mode FROM skill_settings WHERE scope='11111111-1111-4111-8111-111111111111'").get()
  assert.equal(row?.evolution_mode, 'automatic')

  // Timeout scoping
  db.exec('PRAGMA busy_timeout=50')
  let inside = 0
  runWithMaintenanceTimeout(shim, () => {
    inside = db.query('PRAGMA busy_timeout').get().timeout
  })
  assert.equal(inside, 2000)
  assert.equal(db.query('PRAGMA busy_timeout').get().timeout, 50)

  // Corrupt CHECK constraint on memory_meta -> checkSchema must detect invalid schema
  db.exec('DROP TABLE memory_meta; CREATE TABLE memory_meta(scope TEXT, fact TEXT, kind TEXT, origin TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(scope,fact)) STRICT')
  assert.equal(checkSchema(shim), 'invalid schema')
  raw.close()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/schema-v8.test.js`
Expected: FAIL (`checkSchema` / `runWithMaintenanceTimeout` not exported; `MIGRATIONS.length` is 7).

- [ ] **Step 3: Implement Migration v8, `checkSchema()` column/CHECK validation, and `runWithMaintenanceTimeout`**

1. In `src/storage/schema.ts`, define `META_AND_LEASES_SCHEMA_V8`:
   - `CREATE TABLE novera_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`
   - `CREATE TABLE scheduler_leases(scope TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;`
   - `INSERT OR IGNORE INTO skill_settings(scope, evolution_mode, updated_at) SELECT id, 'automatic', unixepoch() * 1000 FROM projects;`
   - `INSERT OR IGNORE INTO skill_settings(scope, evolution_mode, updated_at) SELECT DISTINCT scope, 'automatic', unixepoch() * 1000 FROM skills;`
   - Add `V8_SCHEMA_OBJECTS` and append `META_AND_LEASES_SCHEMA_V8` to `MIGRATIONS`.
2. In `src/storage/index.ts`:
   - Export `checkSchema(db)` and check `V8_SCHEMA_OBJECTS` when `version === 8`, PLUS validate required columns via `PRAGMA table_info(<table>)` for core tables (`memories`, `memory_meta`, `checkpoints`, `skill_settings`, `learning_jobs`, `novera_meta`, `scheduler_leases`) and required `CHECK(` clauses in `sqlite_schema.sql` (`memory_meta` `kind`/`origin`, `skill_settings` `evolution_mode`, `checkpoints` `status`).
   - Export `runWithMaintenanceTimeout(db, fn, timeoutMs = 2000)` setting `PRAGMA busy_timeout=${timeoutMs}` before `fn()` and restoring `PRAGMA busy_timeout=50` in `finally`. Use it inside `initialize()` during the migration transaction (`PRAGMA busy_timeout=50` remains active for online queries!).
3. Update `tests/health/run.py` assertions expecting `PRAGMA user_version == (8,)` and `novera_migrations` `[1,2,3,4,5,6,7,8]` (including adding a v7->v8 upgrade check or updating the target version to `8`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/schema-v8.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/storage/schema.ts src/storage/index.ts tests/health/run.py tests/health/schema-v8.test.js
git commit -m "feat(alpha1a): add v8 meta/leases migration, column-aware checkSchema, and maintenance busy_timeout"
```

---

### Task 5: Per-`(pid, canonicalDirectory)` Reload Guard and Per-Scope SQLite Scheduler Lease

**Files:**
- Create: `src/storage/lease-store.ts`
- Modify: `src/storage/index.ts:164-212` (expose `leases`)
- Modify: `src/learning/scheduler.ts:22-114`
- Modify: `src/continuity/bootstrap.ts:130-205`
- Modify: `src/server.ts:18-244`
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/health/instance-leases.test.js`

**Interfaces:**
- Consumes: `SqliteDb` from `src/storage/db.ts`, `runWithMaintenanceTimeout` from `src/storage/index.ts`.
- Produces:
  - `src/storage/lease-store.ts`: `export type LeaseStore = ReturnType<typeof createLeaseStore>`
  - `src/storage/lease-store.ts`: `export function createLeaseStore(db: SqliteDb): { tryAcquire(scope: string, owner: string, ttlMs: number, nowMs?: number): boolean; renew(scope: string, owner: string, ttlMs: number, nowMs?: number): boolean; release(scope: string, owner: string): void }`
  - `src/learning/scheduler.ts`: optional `leaseStore?: LeaseStore` and `leaseOwner?: string` in `createIdleLearningScheduler(deps)` (acquires per-scope lease before `runNow()`, releases in `finally` / `dispose()`).
  - `src/continuity/bootstrap.ts`: optional `leaseStore?: LeaseStore` and `leaseOwner?: string` in `createBootstrapRunner(deps)` (coordinates cross-process batch runs per scope).
  - `src/server.ts`: module-level `activeSetupInstances: Map<string, () => Promise<void>>` keyed by `${process.pid}:${canonicalDirectory}` (released on `shutdown()`).

- [ ] **Step 1: Write the failing test**

Create `tests/health/instance-leases.test.js` verifying:
1. Two separate `setup()` calls in the same PID for *different* directories (`dirA` and `dirB`) both stay active concurrently without blocking each other.
2. A second `setup()` call in the same PID for the *same* `canonicalDirectory` disposes the prior instance cleanly before registering the new one, and disposing removes the key from the guard map.
3. `createLeaseStore(db)` acquires a lease for `scopeA`, blocks a second `owner2` on `scopeA` until `ttlMs` expires, allows `owner3` on `scopeB` concurrently (no cross-project starvation), and allows re-acquisition after `release(scopeA, owner1)` or TTL expiration.

```js
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import server from '@lyravein/novera'
import { wrapBunDatabase } from '../../dist/storage/db.js'
import { createLeaseStore } from '../../dist/storage/lease-store.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

test('per-scope LeaseStore isolates scopes and expires stale leases', () => {
  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  const db = wrapBunDatabase(shim)
  for (const sql of MIGRATIONS) db.exec(sql)

  const leases = createLeaseStore(db)
  const scopeA = '11111111-1111-4111-8111-111111111111'
  const scopeB = '22222222-2222-4222-8222-222222222222'

  assert.equal(leases.tryAcquire(scopeA, 'win-1', 1000, 5000), true)
  assert.equal(leases.tryAcquire(scopeA, 'win-2', 1000, 5500), false)
  assert.equal(leases.tryAcquire(scopeB, 'win-2', 1000, 5500), true)
  assert.equal(leases.tryAcquire(scopeA, 'win-2', 1000, 6001), true)
  leases.release(scopeA, 'win-2')
  assert.equal(leases.tryAcquire(scopeA, 'win-1', 1000, 6002), true)
  raw.close()
})

test('server setup guard keys on (pid, canonicalDirectory) and cleans up duplicate reload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-guard-'))
  const dirA = join(root, 'a')
  const dirB = join(root, 'b')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  const disposed = []
  const makeCtx = (dir, tag) => ({
    location: { directory: dir },
    rpc: {
      async register(_c, _h) {
        return { async dispose() { disposed.push(tag) } }
      },
    },
  })

  try {
    const closeA1 = await server.setup(makeCtx(dirA, 'A1'))
    const closeB1 = await server.setup(makeCtx(dirB, 'B1'))
    // Duplicate setup on dirA triggers clean teardown of A1 without touching B1
    const closeA2 = await server.setup(makeCtx(dirA, 'A2'))
    assert.deepEqual(disposed, ['A1'])
    await closeA2()
    await closeB1()
    await closeA1()
    assert.ok(disposed.includes('A2') && disposed.includes('B1'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/instance-leases.test.js`
Expected: FAIL (`src/storage/lease-store.ts` missing; `disposed` is `[]` on duplicate `setup`).

- [ ] **Step 3: Implement `lease-store.ts`, `(pid, canonicalDirectory)` guard, and scheduler/bootstrap lease wiring**

1. Create `src/storage/lease-store.ts` using `SqliteDb` and `isValidScope`, performing atomic `runImmediate` upsert (`INSERT INTO scheduler_leases ... ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at, updated_at=excluded.updated_at WHERE scheduler_leases.owner=excluded.owner OR scheduler_leases.expires_at <= ?`) in `tryAcquire`.
2. In `src/storage/index.ts`, instantiate `leases: activeDb ? createLeaseStore(wrapBunDatabase(activeDb)) : undefined`.
3. In `src/learning/scheduler.ts` and `src/continuity/bootstrap.ts`, accept optional `leaseStore` and `leaseOwner` (default `pid-${process.pid}-${randomUUID().slice(0, 8)}`). Acquire a per-scope lease before executing maintenance/bootstrap batches and release it in `finally` / `dispose()`. Wrap idle maintenance DB work in `runWithMaintenanceTimeout` when available.
4. In `src/server.ts`, resolve `canonicalDirectory` safely via `realpathSync`, build `guardKey = `${process.pid}:${canonicalDirectory}``, and if `activeInstances.has(guardKey)`, call the previous shutdown function + `logDiagnostic('control', 'duplicate_setup_reloaded')` before registering the new instance; remove `guardKey` in `shutdown()`.
5. Update `docs/ARCHITECTURE.md` with `src/storage/lease-store.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/instance-leases.test.js tests/health/server.test.js tests/health/learning.test.js tests/health/continuity.test.js`
Expected: PASS on all four test files.

- [ ] **Step 5: Commit**

```bash
git add src/storage/lease-store.ts src/storage/index.ts src/learning/scheduler.ts src/continuity/bootstrap.ts src/server.ts docs/ARCHITECTURE.md tests/health/instance-leases.test.js
git commit -m "feat(alpha1a): add (pid, canonicalDirectory) reload guard and per-scope scheduler leases"
```

---

### Task 6: Fence Unattributed Reuse Credit, Align macOS `locked`, and Flip Skill Default to `semi-automatic`

**Files:**
- Modify: `src/learning/episodes.ts:178-279`
- Modify: `src/diagnostics/platform.ts:54-62`
- Modify: `src/storage/skill-store.ts:65-86`
- Modify: `src/gui/settings.tsx:40`
- Modify: `tests/health/ui.test.js:370` (if needed to match explicit fixture)
- Modify: `tests/integration/live-stage4.py:247-285` (explicitly set `automatic` before testing automatic publication)
- Test: `tests/health/guardrails-alpha1a.test.js`

**Interfaces:**
- Produces:
  - `src/learning/episodes.ts`: `observeCommandOutcome` adds optional `allowUnattributedReuseCredit?: boolean` (default `false`); when `false`, routine command success does not increment `reuse_successes` / `verified_tasks` on existing procedures.
  - `src/diagnostics/platform.ts`: `getPlatformMatrix()` marks `darwin-arm64` and `darwin-x64` as `support: 'locked'`.
  - `src/storage/skill-store.ts`: `getSkillSettings(scope)` returns `{ scope, evolutionMode: 'semi-automatic', updatedAt: 0 }` when no row exists; `updateSkillSettings(scope, evolutionMode, nowMs)` always executes `INSERT ... ON CONFLICT DO UPDATE` (never `DELETE` on `'automatic'`).

- [ ] **Step 1: Write the failing test**

Create `tests/health/guardrails-alpha1a.test.js` testing:
1. `observeCommandOutcome` with `succeeded: true` and no prior failed episode leaves existing procedure `reuseSuccesses === 0` and `verifiedTasks === 1` when `allowUnattributedReuseCredit` is omitted (`false`).
2. `getPlatformMatrix('darwin', 'arm64')` and `getPlatformMatrix('darwin', 'x64')` both list `support: 'locked'` consistently in `supportLevel` and `matrix`.
3. `createSkillStore`: brand-new scope returns `'semi-automatic'`; calling `updateSkillSettings(scope, 'automatic')` inserts an explicit row and returns `'automatic'` on subsequent `getSkillSettings(scope)`.

```js
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import { observeCommandOutcome } from '../../dist/learning/episodes.js'
import { createLearningStore } from '../../dist/storage/learning-store.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { createSkillStore } from '../../dist/storage/skill-store.js'

test('episodes fences unattributed reuse credit, macOS is locked, and skill default is semi-automatic with selectable automatic', () => {
  const macArm = getPlatformMatrix('darwin', 'arm64')
  const macX64 = getPlatformMatrix('darwin', 'x64')
  assert.equal(macArm.supportLevel, 'locked')
  assert.equal(macX64.supportLevel, 'locked')
  assert.equal(macArm.matrix.find((m) => m.target === 'darwin-arm64')?.support, 'locked')
  assert.equal(macArm.matrix.find((m) => m.target === 'darwin-x64')?.support, 'locked')

  const raw = new DatabaseSync(':memory:')
  const shim = {
    query: (sql) => { const s = raw.prepare(sql); return { get: (...p) => s.get(...p), all: (...p) => s.all(...p) } },
    run: (sql, p = []) => raw.prepare(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => Object.assign(fn, { immediate: fn }),
  }
  for (const sql of MIGRATIONS) shim.exec(sql)

  const scope = '11111111-1111-4111-8111-111111111111'
  const learning = createLearningStore(shim)
  learning.upsertProcedureWithEvidence({
    scope,
    key: 'recovery:test-run:runner:pytest',
    category: 'test-run',
    title: 'Use pytest',
    guidance: 'Run pytest',
    triggerTerms: ['test'],
    applicability: 'project-default',
    source: 'src-init',
    taskKey: 'task-init',
    outcome: 'verified',
    nowMs: 1000,
  })
  observeCommandOutcome({
    learning,
    scope,
    worktree: '/tmp/wt',
    taskKey: 'task-2',
    source: 'src-unattributed',
    command: 'pytest',
    succeeded: true,
    nowMs: 2000,
  })
  const proc = learning.getProcedureByKey(scope, 'recovery:test-run:runner:pytest')
  assert.equal(proc.verifiedTasks, 1)
  assert.equal(proc.reuseSuccesses, 1)

  const skills = createSkillStore(shim)
  assert.equal(skills.getSkillSettings(scope).evolutionMode, 'semi-automatic')
  skills.updateSkillSettings(scope, 'automatic', 3000)
  assert.equal(skills.getSkillSettings(scope).evolutionMode, 'automatic')
  const row = shim.query('SELECT evolution_mode FROM skill_settings WHERE scope=?').get(scope)
  assert.equal(row?.evolution_mode, 'automatic')
  raw.close()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/guardrails-alpha1a.test.js`
Expected: FAIL (`darwin-arm64` is `'unverified'`, `proc.verifiedTasks` becomes 2, `evolutionMode` defaults to `'automatic'`, `row` is `undefined`).

- [ ] **Step 3: Implement the three guardrails and update `live-stage4.py`**

1. In `src/learning/episodes.ts`: add `allowUnattributedReuseCredit?: boolean` to `observeCommandOutcome` deps; guard lines 261-277 behind `if (deps.allowUnattributedReuseCredit === true)` so routine command success without a prior failed episode does not fabricate reuse credit.
2. In `src/diagnostics/platform.ts`: update `darwin-arm64` and `darwin-x64` matrix entries to `support: 'locked'` with note `'Deferred until 0.2 cross-platform validation'`.
3. In `src/storage/skill-store.ts`: change line 70 fallback to `'semi-automatic'`, remove the `if (evolutionMode === 'automatic') { DELETE ... }` branch in `updateSkillSettings`, and always run the `INSERT ... ON CONFLICT DO UPDATE` statement.
4. In `src/gui/settings.tsx:40`, change initial signal state from `'automatic'` to `'semi-automatic'`.
5. In `tests/integration/live-stage4.py:247`, add an `ipc_commit` setting `evolutionMode: 'automatic'` right before testing automatic skill publication (or assert default is `'semi-automatic'` first, then switch to `'automatic'`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test tests/health/guardrails-alpha1a.test.js tests/health/advanced.test.js tests/health/learning.test.js tests/health/skills.test.js tests/health/ui.test.js`
Expected: PASS on all five test suites.

- [ ] **Step 5: Commit**

```bash
git add src/learning/episodes.ts src/diagnostics/platform.ts src/storage/skill-store.ts src/gui/settings.tsx tests/integration/live-stage4.py tests/health/guardrails-alpha1a.test.js
git commit -m "feat(alpha1a): fence unattributed reuse credit, lock macOS, and default skills to semi-automatic"
```

---

### Task 7: Live OpenCode V2 Payload Audit Harness (Input to `0.1.3-alpha.2`)

**Files:**
- Create: `tests/integration/live-payload-audit.py`
- Create: `docs/superpowers/specs/2026-12-16-opencode-v2-payload-audit.md` (template/generated findings report capturing observed OpenCode 2.5.1 payloads)

**Interfaces:**
- Consumes: `@opencode/plugin@2.5.1` (`session.hook('prompt')`, `session.hook('context')`, `session.hook('experimental.idle')`, `tool.hook('execute.after')`, `ctx.event.subscribe`, `ctx.vcs`, plugin `dispose` return callback).
- Produces: `tests/integration/live-payload-audit.py` asserting and recording exact live field shapes for:
  - `session.hook('prompt')`: `sessionID`, `messageID`, `delivery`, `prompt`
  - `session.hook('context')`: `messages` roles/IDs/trailing role, `system` (`SystemPart` cache hints), `model`
  - `session.shell.ended`: `shell.status`, `shell.exit`, `shell.signal`, `shell.command`
  - `tool.hook('execute.after')`: `status`, `tool`, `input`, `result`, `error`
  - `ctx.vcs`: branch/status availability
  - `session.hook('experimental.idle')`: `sessionID`, `background` array
  - `session.deleted` and `session.revert.committed` event payloads
  - Plugin `dispose` execution timing on `/api/location/reload` and server shutdown

- [ ] **Step 1: Write the failing audit probe test**

Create `tests/integration/live-payload-audit.py` modeled on `tests/health/run.py` / `tests/integration/live-stage1.py` with a local mock LLM server and an observer plugin that records sanitized shape metadata (field presence, types, trailing message role across multi-tool turns, and hook firing order) into a JSON audit report and asserts every required OpenCode 2.5.1 capability is verified before exit 0.

- [ ] **Step 2: Run the audit probe against current build**

Run: `npm run build && python3 tests/integration/live-payload-audit.py`
Expected: Produces live payload shape observations (or fails fast on any missing/misunderstood SDK field so we capture exact reality).

- [ ] **Step 3: Document observed OpenCode 2.5.1 payload contract for `alpha.2`**

Record the exact verified field shapes, multi-turn `prompt.messageID` vs `context.messages` trailing-role behavior, `experimental.idle` timing, `session.deleted` / `session.revert.committed` delivery, and `dispose()` reliability into `docs/superpowers/specs/2026-12-16-opencode-v2-payload-audit.md` (with zero em dashes).

- [ ] **Step 4: Run full Node test suite + boundary check + live audit**

Run: `npm run build && npm run check:boundaries && node --test tests/health/*.test.js tests/evaluation/*.test.js && python3 tests/integration/live-payload-audit.py`
Expected: All unit/eval tests pass, boundary check passes, and live payload audit passes with report written.

- [ ] **Step 5: Commit**

```bash
git add tests/integration/live-payload-audit.py docs/superpowers/specs/2026-12-16-opencode-v2-payload-audit.md
git commit -m "test(alpha1a): add live OpenCode V2 payload audit harness for alpha.2"
```

---

## Self-Review

1. **Spec coverage:**
   - Bounded rotating JSONL ops log (2 x 512 KB, strict allowlist, no memory IDs/correlation links): Task 2.
   - Silent catch elimination (`lifecycle.ts:385`, `storage/index.ts`, `control/server.ts`) + Doctor `event stream dead` vs `server ready` + abnormal exit: Task 3.
   - OpenCode V2 payload audit as explicit input to `alpha.2`: Task 7.
   - Fence unattributed procedure reuse credit (`episodes.ts:261-277`): Task 6.
   - `busy_timeout=50` on hot path, `2000ms` on maintenance/migration: Task 4.
   - Per-`(pid, canonicalDirectory)` reload guard + per-scope SQLite scheduler lease (`scheduler_leases`): Task 5.
   - Strengthened `checkSchema()` (columns + `CHECK` constraints): Task 4.
   - macOS `locked` alignment (`platform.ts`): Task 6.
   - Explicit-row migration for `semi-automatic` skill default + `skill-store.ts` fix: Tasks 4 & 6.
   - `SqliteDb` interface + boundary check script (`scripts/check-boundaries.mjs`): Task 1.
2. **Step scan:** Every task has concrete file paths, exact TypeScript/JS signatures, test names, assertions, commands, and commit messages; no vague placeholders.
3. **Type consistency:** `SqliteDb`, `wrapBunDatabase`, `LeaseStore`, `checkSchema`, `runWithMaintenanceTimeout`, `configureOperationalLog`, `readOperationalLogState`, `eventStreamState()` match across Tasks 1-7 and existing `src/` files.
4. **Review Focus:** Every one of the 5 Review Focus items has a dedicated test in its owning task (Task 3: stream death, Task 5: same-PID multi-dir & per-scope lease, Task 4 & 6: explicit-row skill migration & `checkSchema()` column/CHECK corruption).
5. **Proportion:** Concise signatures and test assertions without duplicating large code bodies.
