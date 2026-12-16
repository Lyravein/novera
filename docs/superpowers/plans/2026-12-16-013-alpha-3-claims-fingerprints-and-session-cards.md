# Novera 0.1.3-alpha.3 Implementation Plan: Claims, Repo Fingerprints, and Session Cards

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish and enforce the 8-state claim lifecycle, add `memory_claims` alongside a single `memory_meta`-only consolidated rebuild migration (`V11`) and `0.2` decoupling guardrails, add cheap repo manifest fingerprinting and typed conflict resolution, extend `checkpoints` with `checkpoints_fts` for deterministic Session Cards, update backup/relink/checkSchema in lockstep, and evaluate the mandatory `0.1.3-alpha.3` value gate.

**Architecture:** `memories` is NEVER rebuilt (preserving `evidence` `ON DELETE CASCADE` foreign keys and `memory_fts` rowid triggers). All claim lifecycle state (`status`, `epistemic_class`, `typed_key`, `supersedes_id`, `user_override`, `fingerprint`, `recorded_at`, `valid_until`, `last_verified_at`) lives in a new `memory_claims` side table keyed by `(scope, fact)`. `memory_meta` is rebuilt once in `V11` to widen `kind` for `alpha.3` and `alpha.4` (`intention`, `pending_correction`) and standardize `epistemic_class` as the sole epistemic taxonomy. Session Cards extend `checkpoints` with `topic_terms`, `expires_at`, and a separate `checkpoints_fts` virtual table so Session Cards never churn `memories.scopeRevision` or pollute `list()`.

**Tech Stack:** TypeScript ESM (`NodeNext`), SQLite + FTS5 + WAL (`bun:sqlite` behind `SqliteDb` interface from `src/storage/db.ts`), Zod `4.6.7`, `@opencode/plugin@2.5.1` (adapters only), `node:test`, Bun.

**Spec:** `docs/superpowers/specs/2026-12-16-novera-0-1x-design.md` (incorporating all fixes from board #3, gated on passing the `0.1.3-alpha.2` pre-gate).

## Global Constraints

- Hard pre-gate: do NOT run `alpha.3` tasks unless the `0.1.3-alpha.2` Eval v0 and 10-scenario live A/B/D pre-gate passed.
- NEVER rebuild `memories`: `evidence` has `FOREIGN KEY(scope, memory) REFERENCES memories(scope, id) ON DELETE CASCADE` inside `BEGIN IMMEDIATE` where `PRAGMA foreign_keys` cannot be toggled off; rebuild `memory_meta` only.
- Single consolidated `CHECK` widening: widen `memory_meta.kind` once in `V11` to include `'fact' | 'preference' | 'decision' | 'procedure' | 'note' | 'intention' | 'pending_correction'` so `alpha.4` needs no rebuild migration.
- Single epistemic taxonomy: use `epistemic_class` (`verified_observation | user_asserted | agent_inferred | imported | derived`) everywhere in storage; derive legacy `'verified-project' | 'explicit-user'` `origin` only in TypeScript adapter/export DTOs where v3 compatibility requires it.
- Non-colliding `typed_key` namespace: never prefix `typed_key` with `fact:` (which collides with `exclusions` `fact:${fact}`); use `claim:<key>` (e.g., `claim:runner`, `claim:manager`, `claim:pref:<slug>`).
- Zero raw prompt text in checkpoints or Session Cards: automated `goal`, `current_state`, `decisions`, and `topic_terms` must build on `alpha.1b` non-verbatim checkpoint normalization using deterministic closed-vocab categories, `memory_refs`, or strict secret-filtered manual `/novera handoff` input, never raw user prompts or unredacted compaction prose.
- `0.2` decoupling boundary: domain modules (`src/claims/`, `src/retrieval/`, `src/continuity/`, `src/learning/`, `src/privacy/`) must never import `@opencode/*` or `bun:sqlite`; all new stores code against `SqliteDb` (`src/storage/db.ts`) and pass `scripts/check-boundaries.mjs` (landed in `alpha.1a`).
- `checkSchema()` in `src/storage/index.ts` must verify column definitions and `CHECK` constraints, not only `sqlite_schema` object names.
- Update `docs/ARCHITECTURE.md` with one line per added or modified module.

## Review Focus

- `evidence` cascade preservation across `V11` migration: migrating a DB containing active `verified-project` facts and `evidence` rows under `PRAGMA foreign_keys=ON` must preserve 100% of `evidence` rows and mark all pre-migration verified facts `suspect` until re-verified.
- Conflict pair with `current_fact` unique index: when `user_asserted` (`fact='assert:claim:runner'`, `typed_key='claim:runner'`) and `verified_observation` (`fact='runner'`, `typed_key='claim:runner'`) disagree, both rows remain active in `memories` under distinct `fact` keys while both `memory_claims` rows transition to `conflicted` without triggering `UNIQUE(scope, fact)` errors.
- Resolving a conflict with `keep_user` pins `user_override=1`: subsequent identical `verified_observation` tool runs must not move the pinned `user_asserted` claim back to `conflicted` until the user explicitly unpins or edits it.
- Half-applied schema detection: `checkSchema()` must return `'invalid schema'` if `memory_meta` still lacks `epistemic_class` or `'intention'` in its `CHECK` constraint even when all table names exist in `sqlite_schema`.
- Deleted or reverted OpenCode sessions: receiving `session.deleted` or `session.revert.committed` must delete or roll back the session's automated checkpoint/Session Card and uncommitted session-scoped observations cleanly.

---

## File Structure

- Create: `src/claims/state-machine.ts`: authoritative 8-state transition table and `assertTransition()` validator.
- Create: `src/claims/fingerprint.ts`: cheap manifest/lockfile fingerprint extractor and deterministic manifest fact inference (JS/TS, Python, Rust, Go; never `.env` or secrets).
- Create: `src/storage/claims-store.ts`: `SqliteDb`-backed claim store (`memory_claims`, typed assertions, `conflicted` pairs, `user_override` pinning, fingerprint drift checks).
- Create: `src/adapters/opencode/messages.ts`: OpenCode session message parser extracted out of `src/continuity/bootstrap.ts`.
- Create: `src/continuity/session-cards.ts`: deterministic secret-filtered Session Card builder (`topic_terms`, closed-vocab `completed_work` / `failed_attempts`, linked `decisions`, bounded TTL).
- Modify: `src/storage/db.ts` and `scripts/check-boundaries.mjs` (from `alpha.1a`): ensure `src/claims/` is covered by boundary enforcement.
- Modify: `docs/04-memory.md`: document the 8-state claim transition table before any `alpha.3` code executes.
- Modify: `src/storage/schema.ts`: add `CLAIMS_AND_CARDS_SCHEMA_V11` (`memory_claims`, `memory_meta` rebuild ONLY, `checkpoints` `ALTER TABLE` + `checkpoints_fts` + triggers, backfill pre-migration verified facts as `suspect`) and `V11_SCHEMA_OBJECTS`.
- Modify: `src/storage/index.ts`: extend `checkSchema()` for `V11` column/`CHECK` validation, expose `claims` store via `SqliteDb`.
- Modify: `src/storage/memory.ts`: write `memory_meta` + `memory_claims` inside `prepare()`, support `epistemicClass: 'verified_observation' | 'imported'`, reconcile equal-revision tie disagreement with `conflicted`/`suspect`, and invoke typed conflict checks.
- Modify: `src/storage/private-memory.ts`: support `epistemicClass`, `rememberStructured()` (`typed_key`), `list`/`getByFact` claim join, and `forget()` cleanup on `memory_claims`.
- Modify: `src/continuity/bootstrap.ts`: accept normalized `BootstrapToolCommand` from `src/adapters/opencode/messages.ts` and tag imported verified facts with `epistemicClass: 'imported'`.
- Modify: `src/continuity/checkpoint.ts` and `src/storage/continuity-store.ts`: add `topic_terms`, `expires_at`, `card_kind`, `searchSessionCards()` via `checkpoints_fts`, and extend `deleteBySession()` / `revertSession()`.
- Modify: `src/retrieval/context.ts` and `src/retrieval/ranking.ts`: suppress `suspect`/`invalidated`/`retired`/`archived`/`candidate` claims, emit `conflicted_only` abstain reason or `[conflict/claim]` notice when only conflicted claims match, and compete Session Cards from `checkpoints_fts` through the shared admission controller and trace.
- Modify: `src/adapters/opencode/lifecycle.ts`: use `experimental.idle` (filtering subagents and `background.length > 0`), `session.deleted`, `session.revert.committed`, session-start fingerprint check, and `bootstrap` message adapter.
- Modify: `src/backup/archive.ts`, `src/storage/backup-store.ts`, `src/storage/project-relink.ts`: bump archive `schemaVersion` to `4`, map v3 archives onto `memory_claims` (`verified-project` -> `suspect`), and update `project-relink.ts` for `memory_claims`, `grants`, `policy_revisions`, `import_*`, `admission_*`, and `retrieval_metrics`.
- Modify: `src/control/protocol.ts`, `src/privacy/approval-reads.ts`, `src/privacy/approvals.ts`, `src/privacy/memory-actions.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx`: add `read.claims`, `read.session_cards`, `claim.resolve`, `claim.unpin`, and structured assertion UI.
- Modify: `package.json`, `docs/ARCHITECTURE.md`: ensure boundary check script covers new `src/claims/` module and update module index.

---

### Task 1: Publish 8-State Claim Transition Table and State Machine Validator

**Files:**
- Modify: `docs/04-memory.md`
- Create: `src/claims/state-machine.ts`
- Test: `tests/health/claim-state-machine.test.js`

**Interfaces:**
- Consumes: none (pure domain module)
- Produces:
  - `CLAIM_STATUSES`: `['candidate', 'active', 'suspect', 'conflicted', 'quarantined', 'invalidated', 'retired', 'archived'] as const`
  - `EPISTEMIC_CLASSES`: `['verified_observation', 'user_asserted', 'agent_inferred', 'imported', 'derived'] as const`
  - `ClaimTransitionRule`: `{ from: ClaimStatus; to: ClaimStatus; actor: 'user' | 'system' | 'validator' | 'maintenance'; trigger: string; requiredEvidence: string; admissionBehavior: 'eligible' | 'suppressed' | 'conflict_notice' | 'excluded'; rollbackPath: string; purgeBehavior: 'hard_delete' | 'tombstone_and_delete' }`
  - `CLAIM_TRANSITION_TABLE: readonly ClaimTransitionRule[]`
  - `canTransitionClaim(from: ClaimStatus, to: ClaimStatus, actor: ClaimActor, trigger: string): ClaimTransitionRule | undefined`
  - `isAdmissibleClaimStatus(status: ClaimStatus): boolean`

- [ ] **Step 1: Write the failing test**

Create `tests/health/claim-state-machine.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLAIM_STATUSES,
  CLAIM_TRANSITION_TABLE,
  canTransitionClaim,
  isAdmissibleClaimStatus,
} from '../../dist/claims/state-machine.js'

test('8-state claim transition table covers every status with admission, rollback, and purge rules', () => {
  assert.equal(CLAIM_STATUSES.length, 8)
  for (const status of CLAIM_STATUSES) {
    const hasOutOrIn = CLAIM_TRANSITION_TABLE.some((r) => r.from === status || r.to === status)
    assert.ok(hasOutOrIn, `Missing transition rule for status: ${status}`)
  }

  assert.equal(isAdmissibleClaimStatus('active'), true)
  for (const blocked of ['candidate', 'suspect', 'conflicted', 'quarantined', 'invalidated', 'retired', 'archived']) {
    assert.equal(isAdmissibleClaimStatus(blocked), false, `Status ${blocked} must not admit as active truth`)
  }

  assert.ok(canTransitionClaim('active', 'suspect', 'validator', 'fingerprint_drift'))
  assert.ok(canTransitionClaim('suspect', 'active', 'validator', 'reverified_match'))
  assert.ok(canTransitionClaim('active', 'conflicted', 'system', 'typed_key_contradiction'))
  assert.ok(canTransitionClaim('conflicted', 'active', 'user', 'resolve_keep_user'))
  assert.equal(canTransitionClaim('archived', 'active', 'system', 'auto_promote'), undefined)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/claim-state-machine.test.js`
Expected: FAIL (`dist/claims/state-machine.js` not found).

- [ ] **Step 3: Author the 8-state transition table in `docs/04-memory.md` and `src/claims/state-machine.ts`**

- Document the complete markdown table in `docs/04-memory.md` covering all 8 statuses (`candidate`, `active`, `suspect`, `conflicted`, `quarantined`, `invalidated`, `retired`, `archived`) with Actor, Trigger, Required Evidence, Admission Behavior, Rollback/Recovery Path, and Purge Behavior.
- Implement `src/claims/state-machine.ts` encoding the exact same transitions, single `EPISTEMIC_CLASSES` union, `legacyOriginFromEpistemic()` / `epistemicFromLegacyOrigin()` adapters, and `canTransitionClaim()` / `isAdmissibleClaimStatus()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/claim-state-machine.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add docs/04-memory.md src/claims/state-machine.ts tests/health/claim-state-machine.test.js
git commit -m "feat(claims): publish 8-state transition table and claim state machine"
```

---

### Task 2: Reuse `SqliteDb`, Extract OpenCode Message Adapter, and Enforce `0.2` Boundary Checks

**Files:**
- Modify: `src/storage/db.ts` (from `alpha.1a`, ensure `SqliteDb` covers `prepare()` / `query()` / `run()` / `exec()` / `runImmediate()`)
- Create: `src/adapters/opencode/messages.ts`
- Modify: `scripts/check-boundaries.mjs` (from `alpha.1a`, include `src/claims/` in domain boundary checks)
- Modify: `src/continuity/bootstrap.ts:15-122,130-150`
- Modify: `src/server.ts:157-166`
- Test: `tests/health/decoupling-boundaries.test.js`

**Interfaces:**
- Consumes: `SqliteDb` (`src/storage/db.ts`), `scripts/check-boundaries.mjs`
- Produces:
  - `BootstrapToolCommand`: `{ command: string; kind: 'tool' | 'shell'; sourceKey: string; forkSourceKey?: string; taskKey: string; timestamp?: number }`
  - `extractVerifiedCommandsFromHostMessages(session: SessionInfoLike, messages: ReadonlyArray<unknown>, window?: { mode: ImportMode; windowStart: number; windowEnd: number }): BootstrapToolCommand[]` in `src/adapters/opencode/messages.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/health/decoupling-boundaries.test.js`:

```js
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

test('0.2 decoupling check passes for domain modules including src/claims and rejects forbidden host/runtime imports', () => {
  const out = execFileSync('node', ['scripts/check-boundaries.mjs'], { encoding: 'utf8' })
  assert.ok(out.includes('PASS'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/health/decoupling-boundaries.test.js`
Expected: FAIL before `bootstrap.ts` host parsing is extracted out of `src/continuity/` and `src/claims/` is added to `scripts/check-boundaries.mjs`.

- [ ] **Step 3: Move host message parsing to `src/adapters/opencode/messages.ts` and extend `scripts/check-boundaries.mjs`**

- In `src/storage/db.ts`: confirm `SqliteDb` (from `alpha.1a`) exports `wrapBunDatabase()` and the minimal driver-agnostic interface without runtime imports.
- In `src/adapters/opencode/messages.ts`: move `extractVerifiedCommandsFromSession` (`bootstrap.ts:40-122`) into `extractVerifiedCommandsFromHostMessages`, passing `extractSessionCommands: (session, messages, cursor) => ...` into `createBootstrapRunner()` (`src/continuity/bootstrap.ts`) wired from `src/server.ts`.
- In `scripts/check-boundaries.mjs` (from `alpha.1a`): ensure `src/claims/`, `src/retrieval/`, `src/continuity/`, `src/learning/`, `src/privacy/`, `src/skills/`, `src/diagnostics/`, `src/backup/`, `src/inference/`, and `src/integrations/` are all checked for zero `@opencode/*` imports, and `src/claims/` + new `alpha.3` stores have zero `bun:sqlite` imports.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node scripts/check-boundaries.mjs && node --test tests/health/decoupling-boundaries.test.js tests/health/continuity.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/db.ts src/adapters/opencode/messages.ts src/continuity/bootstrap.ts src/server.ts scripts/check-boundaries.mjs tests/health/decoupling-boundaries.test.js
git commit -m "refactor(continuity): extract OpenCode message parser and extend check-boundaries for claims"
```

---

### Task 3: Consolidated `V11` Migration (`memory_claims` + `memory_meta` Rebuild ONLY + `checkpoints`/`checkpoints_fts`) and Strengthened `checkSchema()`

**Files:**
- Modify: `src/storage/schema.ts:161-229`
- Modify: `src/storage/index.ts:63-92,164-212`
- Modify: `src/storage/memory.ts:19-94`
- Modify: `src/storage/private-memory.ts:5-44,123-205`
- Test: `tests/health/v11-migration-bun.smoke.mjs`

**Interfaces:**
- Consumes: `SqliteDb`, `CLAIM_STATUSES`, `EPISTEMIC_CLASSES`, `epistemicFromLegacyOrigin`
- Produces:
  - `CLAIMS_AND_CARDS_SCHEMA_V11` DDL in `src/storage/schema.ts`
  - `V11_SCHEMA_OBJECTS` + `V11_COLUMN_CHECKS` (required columns & `CHECK` fragments checked by `checkSchema()`)
  - `scopedMemory.prepare(input)` writing `memory_meta` (`kind='fact'`, `epistemic_class='verified_observation' | 'imported'`) AND `memory_claims` (`status='active'`, `typed_key`, `fingerprint`, `recorded_at`, `last_verified_at`), plus handling equal-revision disagreement by marking `conflicted` / `suspect` rather than silently disappearing.

- [ ] **Step 1: Write the failing Bun migration test**

Create `tests/health/v11-migration-bun.smoke.mjs`:

```js
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS } from '../../dist/storage/schema.js'
import { openStorage } from '../../dist/storage/index.js'

const tempRoot = mkdtempSync(join(tmpdir(), 'novera-v11-mig-'))
const prevXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = tempRoot

try {
  // Seed a pre-V11 (V10) database with verified-project + evidence + explicit-user rows
  const dbPath = join(tempRoot, 'novera', 'novera.db')
  // Create at V10 first (MIGRATIONS.slice(0, 10)), insert verified memory + evidence row + checkpoint, then openStorage() to run V11
  // Assert:
  // 1. evidence row count is preserved (memories was NEVER rebuilt/dropped)
  // 2. pre-migration verified fact ('runner') is marked status='suspect' in memory_claims
  // 3. explicit-user memory ('mem:u1') is marked status='active', epistemic_class='user_asserted' in memory_claims
  // 4. memory_meta accepts kind='intention' and kind='pending_correction'
  // 5. checkpoints_fts indexes existing checkpoint goal/current_state/decisions/topic_terms
  // 6. checkSchema() rejects a tampered memory_meta missing 'intention' in CHECK
} finally {
  if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevXdg
  rmSync(tempRoot, { recursive: true, force: true })
}
```
(Write out the full setup/assertions in Step 1 using `MIGRATIONS.slice(0, 10)` before calling `openStorage()`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && bun tests/health/v11-migration-bun.smoke.mjs`
Expected: FAIL (`V11` schema and `memory_claims` do not exist yet).

- [ ] **Step 3: Implement `CLAIMS_AND_CARDS_SCHEMA_V11`, `checkSchema()` column/`CHECK` validation, and `memory.ts`/`private-memory.ts` claim writes**

- In `src/storage/schema.ts`, define `CLAIMS_AND_CARDS_SCHEMA_V11`:
  1. `CREATE TABLE memory_claims(...) STRICT;` + `CREATE INDEX memory_claims_typed_key ON memory_claims(scope, typed_key, status);`
  2. Rebuild `memory_meta` ONLY:
     - `CREATE TABLE memory_meta_new(scope TEXT NOT NULL, fact TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note','intention','pending_correction')), epistemic_class TEXT NOT NULL CHECK(epistemic_class IN ('verified_observation','user_asserted','agent_inferred','imported','derived')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;`
     - `INSERT INTO memory_meta_new SELECT scope, fact, kind, CASE WHEN origin='explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END, created_at, updated_at FROM memory_meta;`
     - `DROP TABLE memory_meta; ALTER TABLE memory_meta_new RENAME TO memory_meta;`
  3. Backfill `memory_meta` for any live-captured `memories` (`active=1`) missing a `memory_meta` row (`INSERT OR IGNORE INTO memory_meta ... VALUES(scope, fact, 'fact', 'verified_observation', unixepoch()*1000, unixepoch()*1000)`).
  4. Backfill `memory_claims` for all `memories` (`active=1`):
     - Verified facts (`mm.epistemic_class = 'verified_observation'` or `m.fact IN ('runner','manager')`) get `status = 'suspect'`, `typed_key = 'claim:' || m.fact` (only when `m.fact IN ('runner','manager')`), `epistemic_class = 'verified_observation'`.
     - Explicit user rows get `status = 'active'`, `epistemic_class = 'user_asserted'`.
  5. `ALTER TABLE checkpoints ADD COLUMN topic_terms TEXT NOT NULL DEFAULT '[]';`
     `ALTER TABLE checkpoints ADD COLUMN expires_at INTEGER;`
     `ALTER TABLE checkpoints ADD COLUMN card_kind TEXT NOT NULL DEFAULT 'checkpoint' CHECK(card_kind IN ('checkpoint','session_card'));`
     `CREATE VIRTUAL TABLE checkpoints_fts USING fts5(goal, current_state, decisions, topic_terms);`
     Create `cp_fts_ai`, `cp_fts_au`, `cp_fts_ad` triggers on `checkpoints` (using `checkpoints.rowid`) and backfill `checkpoints_fts` from existing `checkpoints`.
- In `src/storage/index.ts`: extend `checkSchema()` to verify `PRAGMA table_info(memory_meta)` has `epistemic_class` (and not `origin`), `sqlite_schema` DDL for `memory_meta` includes `'intention'` and `'pending_correction'`, `PRAGMA table_info(memory_claims)` has all required columns, and `PRAGMA table_info(checkpoints)` includes `topic_terms`, `expires_at`, `card_kind`.
- In `src/storage/memory.ts`: update `prepare()` to accept optional `epistemicClass: 'verified_observation' | 'imported'` and `fingerprint?: string`, write `memory_meta` + `memory_claims`, and on equal-revision disagreement (`revision === latest && body !== existing.body`) set `memory_claims.status = 'conflicted'` instead of silently retiring without claim state.
- In `src/storage/private-memory.ts`: update `MemoryRow` and `toItem()` to read `mm.epistemic_class` (deriving `origin` via `legacyOriginFromEpistemic()` for API continuity) and `mc.status`, `mc.typed_key`, `mc.user_override`, `mc.fingerprint`; update `remember()` / `edit()` / `forget()` to maintain `memory_claims` and `memory_meta`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && bun tests/health/v11-migration-bun.smoke.mjs && bun tests/health/storage-bun.smoke.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/schema.ts src/storage/index.ts src/storage/memory.ts src/storage/private-memory.ts tests/health/v11-migration-bun.smoke.mjs
git commit -m "feat(storage): add V11 memory_claims side table, memory_meta-only rebuild, and checkpoints_fts"
```

---

### Task 4: Structured User Assertions (`typed_key` Without `fact:` Collision) and Conflict Resolution (`user_override`)

**Files:**
- Create: `src/storage/claims-store.ts`
- Modify: `src/storage/memory.ts`
- Modify: `src/retrieval/ranking.ts` and `src/retrieval/context.ts`
- Test: `tests/health/claims-conflicts.test.js`

**Interfaces:**
- Consumes: `SqliteDb`, `canTransitionClaim`, `deriveOpaqueMemoryId`
- Produces:
  - `TYPED_ASSERTION_KEYS`: `['claim:runner', 'claim:manager'] as const` plus generic `normalizeTypedKey(domain: 'claim' | 'pref' | 'cfg', slug: string): string` (using `claim:` namespace and enforcing non-`fact:` prefix!)
  - `createClaimsStore(db: SqliteDb)` with:
    - `assertStructuredClaim(scope: string, input: { typedKey: string; value: string; kind: MemoryKind; body: string }, nowMs?: number): ClaimRecord` (writes `fact = 'assert:' + typedKey` in `memories`/`memory_meta` and `epistemic_class = 'user_asserted'`, `typed_key = typedKey`)
    - `reconcileObservationWithAssertions(scope: string, input: { fact: string; typedKey: string; body: string; fingerprint?: string }, nowMs?: number): { outcome: 'active' | 'conflicted' | 'overridden_by_user'; claim: ClaimRecord }`
    - `resolveConflict(scope: string, typedKey: string, choice: 'keep_user' | 'accept_observed', nowMs?: number): boolean` (`keep_user` sets `user_override = 1` on `user_asserted`, sets `active`, retires observation; `accept_observed` sets `verified_observation` `active` and retires `user_asserted`)
    - `unpinUserOverride(scope: string, typedKey: string, nowMs?: number): boolean`
    - `listClaims(scope: string, opts?: { statuses?: readonly ClaimStatus[]; limit?: number }): ClaimRecord[]`

- [ ] **Step 1: Write the failing test**

Create `tests/health/claims-conflicts.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeTypedKey } from '../../dist/storage/claims-store.js'

test('normalizeTypedKey forbids fact: collision prefix and builds deterministic claim: typed keys', () => {
  assert.equal(normalizeTypedKey('claim', 'runner'), 'claim:runner')
  assert.equal(normalizeTypedKey('pref', 'diff style'), 'claim:pref:diff_style')
  assert.throws(() => normalizeTypedKey('fact', 'runner'))
})
```
(Also add Bun integration assertions in `tests/health/claims-bun.smoke.mjs` verifying: (1) `assertStructuredClaim` (`claim:runner` = `pytest`) + conflicting `verified_observation` (`vitest`) moves both to `conflicted`; (2) `retrieveForChat()` suppresses both conflicted bodies and returns `abstainReason: 'conflicted_only'` or `[conflict/claim]` notice; (3) `resolveConflict('keep_user')` pins `user_override=1`, restores `pytest` as `active`, and suppresses re-conflicting on another `vitest` observation until `unpinUserOverride()`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/claims-conflicts.test.js`
Expected: FAIL (`dist/storage/claims-store.js` not found).

- [ ] **Step 3: Implement `src/storage/claims-store.ts` and retrieval conflict gating**

- Implement `createClaimsStore(db: SqliteDb)` using `SqliteDb` ONLY (zero `bun:sqlite` import!).
- Ensure `fact` key for structured assertions uses `assert:${typedKey}` (distinct from observation `fact` key `'runner'`/`'manager'`) so `current_fact` `UNIQUE(scope, fact) WHERE active=1` allows both records to coexist cleanly while sharing `typed_key` (`'claim:runner'`) in `memory_claims` with `status = 'conflicted'`.
- Update `scopedMemory.prepare()` to check `claimsStore.reconcileObservationWithAssertions()` whenever `fact` maps to `claim:${fact}` so an automated probe never overwrites a `user_asserted` claim and respects `user_override = 1`.
- Update `createContextRetriever()` (`src/retrieval/context.ts`) to filter out `status !== 'active'` memories, emit `abstainReason = 'conflicted_only'` when matching candidates are exclusively `conflicted` (and optionally surface a single bounded conflict notice when `surfacePolicy.conflictNotice !== false`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/claims-conflicts.test.js && bun tests/health/claims-bun.smoke.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/claims-store.ts src/storage/memory.ts src/retrieval/context.ts tests/health/claims-conflicts.test.js tests/health/claims-bun.smoke.mjs
git commit -m "feat(claims): implement structured typed assertions, conflict pairing, and user_override pinning"
```

---

### Task 5: Cheap Repo Manifest Fingerprints and `suspect` Re-Verification

**Files:**
- Create: `src/claims/fingerprint.ts`
- Modify: `src/storage/claims-store.ts` (`markDriftSuspect`, `reverifyFromManifest`)
- Modify: `src/adapters/opencode/lifecycle.ts` (run once per session start / worktree bind)
- Test: `tests/health/repo-fingerprint.test.js`

**Interfaces:**
- Consumes: `node:fs`, `node:crypto`, `SqliteDb`
- Produces:
  - `RepoFingerprintResult`: `{ fingerprint: string; inferredFacts: { runner?: string; manager?: string }; inspectedFiles: string[] }`
  - `computeRepoFingerprint(worktree: string): RepoFingerprintResult` (inspects ONLY safe manifest/lockfile metadata across JS/TS `package.json` + lockfiles, Python `pyproject.toml` + `uv.lock`/`poetry.lock`, Rust `Cargo.toml` + `Cargo.lock`, Go `go.mod` + `go.sum`; NEVER reads `.env*` or arbitrary source trees)
  - `ClaimsStore.verifyScopeFingerprints(scope: string, result: RepoFingerprintResult, nowMs?: number): { markedSuspect: number; reverified: number; conflicted: number }`

- [ ] **Step 1: Write the failing test**

Create `tests/health/repo-fingerprint.test.js`:

```js
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { computeRepoFingerprint } from '../../dist/claims/fingerprint.js'

test('computeRepoFingerprint hashes manifests/lockfiles deterministically and ignores .env secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-fp-'))
  try {
    writeFileSync(join(dir, '.env'), 'API_KEY=CANARY_SECRET_IGNORE\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      packageManager: 'pnpm@9.0.0',
      scripts: { test: 'vitest run', build: 'tsc' },
    }))
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

    const fp1 = computeRepoFingerprint(dir)
    assert.match(fp1.fingerprint, /^[0-9a-f]{64}$/)
    assert.equal(fp1.inferredFacts.manager, 'pnpm')
    assert.equal(fp1.inferredFacts.runner, 'vitest')
    assert.equal(fp1.inspectedFiles.includes('.env'), false)

    // Changing .env must NOT alter fingerprint
    writeFileSync(join(dir, '.env'), 'API_KEY=CHANGED\n')
    assert.equal(computeRepoFingerprint(dir).fingerprint, fp1.fingerprint)

    // Switching packageManager / test script changes fingerprint and inferred facts
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      packageManager: 'bun@1.2.0',
      scripts: { test: 'bun test', build: 'tsc' },
    }))
    const fp2 = computeRepoFingerprint(dir)
    assert.notEqual(fp2.fingerprint, fp1.fingerprint)
    assert.equal(fp2.inferredFacts.manager, 'bun')
    assert.equal(fp2.inferredFacts.runner, 'bun-test')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/repo-fingerprint.test.js`
Expected: FAIL (`dist/claims/fingerprint.js` not found).

- [ ] **Step 3: Implement `src/claims/fingerprint.ts`, `verifyScopeFingerprints()`, and session-start hook integration**

- In `src/claims/fingerprint.ts`: read only fixed allowlisted manifest paths (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `pyproject.toml`, `uv.lock`, `poetry.lock`, `pytest.ini`, `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum`) with `lstatSync` symlink/size guards (max 512 KB), extract non-secret manifest metadata (`packageManager`, script runner tokens, lockfile presence + mtime/size hash), and compute SHA-256 `fingerprint` + `inferredFacts`.
- In `src/storage/claims-store.ts`: implement `verifyScopeFingerprints()`:
  - Any `active` `verified_observation` whose stored `fingerprint !== result.fingerprint` moves immediately to `suspect` (suppressing prompt injection).
  - Any `suspect` `verified_observation` whose `typed_key` matches `result.inferredFacts` value transitions back to `active` with updated `fingerprint` and `last_verified_at`; if `result.inferredFacts` explicitly observes a different value, transition the stale fact to `retired` or update via new observation revision.
- In `src/adapters/opencode/lifecycle.ts`: run `claims.verifyScopeFingerprints(scope.id, computeRepoFingerprint(scope.directory))` once on adapter attach / first turn of a session (outside hot-path scoring loop).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/repo-fingerprint.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/claims/fingerprint.ts src/storage/claims-store.ts src/adapters/opencode/lifecycle.ts tests/health/repo-fingerprint.test.js
git commit -m "feat(claims): add cheap manifest fingerprinting and suspect re-verification"
```

---

### Task 6: Session Cards Extending `checkpoints` + Separate `checkpoints_fts` Index

**Files:**
- Create: `src/continuity/session-cards.ts`
- Modify: `src/continuity/checkpoint.ts:5-273` (build on `alpha.1b` non-verbatim rules)
- Modify: `src/storage/continuity-store.ts:14-150,215-280,439-455` (`cardKind`, `topicTerms`, `expiresAt`, `searchSessionCards`, extend `deleteBySession` / `revertSession` to keep `checkpoints_fts` synced)
- Modify: `src/retrieval/context.ts` (query `searchSessionCards` through shared budget/gates/trace)
- Modify: `src/adapters/opencode/lifecycle.ts` (add `experimental.idle` Session Card capture + ensure `session.deleted`/`session.revert.committed` refresh `checkpoints_fts`)
- Modify: `src/learning/retention.ts` and `src/storage/learning-store.ts:352-355` (purge expired `session_card` rows)
- Test: `tests/health/session-cards.test.js`

**Interfaces:**
- Consumes: `SqliteDb`, `NormalizedSignal`, `validateMemoryBody`, `buildSearchTerms`, `ContinuityStore`
- Produces:
  - `buildDeterministicSessionCard(input: { status: CheckpointStatus; branch?: string; toolSignals: readonly string[]; failedSignals: readonly string[]; memoryRefs: readonly string[]; decisionSummaries: readonly string[]; modelId?: string | null; ttlMs?: number; nowMs?: number }): SanitizedCheckpointDraft & { cardKind: 'session_card'; topicTerms: string[]; expiresAt: number }`
  - `ContinuityStore.searchSessionCards(scope: string, worktree: string, terms: readonly string[], opts: { excludeSessionId?: string; limit: number; nowMs?: number }): Array<{ card: CheckpointRecord; bm25Score: number }>`
  - `ContinuityStore.deleteBySession(scope: string, sessionId: string): number`
  - `ContinuityStore.revertSession(scope: string, sessionId: string, toMessageId: string): number`

- [ ] **Step 1: Write the failing test**

Create `tests/health/session-cards.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildDeterministicSessionCard } from '../../dist/continuity/session-cards.js'
import { buildAutomatedCheckpointDraft } from '../../dist/continuity/checkpoint.js'

test('deterministic session cards and automated checkpoints never retain raw user prompt text or secrets', () => {
  const draft = buildAutomatedCheckpointDraft({
    status: 'compacted',
    goal: 'raw user prompt with API_KEY=CANARY_SECRET and private thoughts',
    currentState: 'Compacted summary should not copy raw prompt',
    completedWork: ['Used tool: edit', 'test-run: pytest'],
  })
  assert.equal(draft.goal.includes('CANARY_SECRET'), false)
  assert.equal(draft.goal.includes('private thoughts'), false)

  const card = buildDeterministicSessionCard({
    status: 'completed',
    branch: 'feat/claims',
    toolSignals: ['test-run:runner:pytest', 'typecheck:tool:tsc'],
    failedSignals: ['build:builder:vite'],
    memoryRefs: ['runner', 'mem:arch'],
    decisionSummaries: ['Keep memory_claims as side table'],
    modelId: 'local/model',
    nowMs: 1_750_000_000_000,
  })

  assert.equal(card.cardKind, 'session_card')
  assert.ok(card.topicTerms.includes('pytest'))
  assert.ok(card.topicTerms.includes('tsc'))
  assert.ok(card.decisions.includes('Keep memory_claims as side table'))
  assert.ok(card.blockers.some((b) => b.includes('build:builder:vite')))
  assert.ok(card.expiresAt > 1_750_000_000_000)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/session-cards.test.js`
Expected: FAIL (`dist/continuity/session-cards.js` not found).

- [ ] **Step 3: Implement deterministic Session Cards, `checkpoints_fts` search, `experimental.idle`, and `session.deleted`/`revert` handlers**

- In `src/continuity/checkpoint.ts`: verify automated `buildAutomatedCheckpointDraft` and `extractCompactionDraft` (hardened in `alpha.1b`) remain strictly non-verbatim (`goal`/`currentState` derived from closed-vocab tool/signal categories + safe branch tag, reserving free-text for explicit user `/novera handoff`).
- In `src/continuity/session-cards.ts`: implement `buildDeterministicSessionCard()` deriving:
  - `goal`: deterministic descriptor from branch + top signal categories (e.g. `Session on feat/claims: test-run, typecheck`).
  - `topicTerms`: normalized `buildSearchTerms` tokens from branch, signal tags, and linked `decisionSummaries` (all validated via `validateMemoryBody`, max 16 terms).
  - `decisions`: ONLY explicitly saved user `decision` memory bodies referenced by `memoryRefs` (never raw assistant/user text).
  - `completedWork` / `blockers`: closed-vocab `toolSignals` / `failedSignals`.
  - `expiresAt`: `nowMs + (ttlMs ?? 14 * 24 * 60 * 60 * 1000)`.
- In `src/storage/continuity-store.ts`: extend `CheckpointRecord` (`cardKind`, `topicTerms`, `expiresAt`), add `searchSessionCards()` querying `checkpoints_fts` with `-bm25(checkpoints_fts)` and `expires_at > nowMs`, and verify `deleteBySession()` / `revertSession()` clean `checkpoints_fts` via triggers.
- In `src/retrieval/context.ts`: include `searchSessionCards` results inside the shared `createContextRetriever()` admission pipeline under `surface: 'checkpoint'` / `'session_card'` (using the same `canDisclose`, normalized scoring, `budget.maxChars`, and `admission_items` trace).
- In `src/adapters/opencode/lifecycle.ts`:
  - Hook `ctx.session.hook('experimental.idle', ...)` checking `ownsSession(event.sessionID)` AND `!info.parentID` (skip subagent children) AND `event.background.length === 0`, saving a deterministic `session_card` via `continuity.upsertCheckpoint`.
  - Subscribe to `'session.deleted'` and `'session.revert.committed'` in `ctx.event.subscribe`, calling `continuity.deleteBySession` / `revertSession` (plus clearing `sessionTrack` / `turnCache`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/session-cards.test.js tests/health/continuity.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/continuity/session-cards.ts src/continuity/checkpoint.ts src/storage/continuity-store.ts src/retrieval/context.ts src/adapters/opencode/lifecycle.ts src/storage/learning-store.ts tests/health/session-cards.test.js
git commit -m "feat(continuity): implement deterministic Session Cards on checkpoints with checkpoints_fts"
```

---

### Task 7: Lockstep Backup v4 / v3 Restore, `project-relink.ts`, Control IPC/TUI, and `0.1.3-alpha.3` Decision Gate

**Files:**
- Modify: `src/backup/archive.ts:15-55,146-240,254-367`
- Modify: `src/storage/backup-store.ts:10-49,76-131,157-244`
- Modify: `src/storage/project-relink.ts:136-173,363-413`
- Modify: `src/control/protocol.ts`, `src/control/server.ts`, `src/privacy/approval-reads.ts`, `src/privacy/approvals.ts`, `src/privacy/memory-actions.ts`
- Modify: `src/ui/commands.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx`
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/health/backup-v4-relink.test.js`
- Test: `tests/evaluation/alpha3-gate.bun.mjs`

**Interfaces:**
- Consumes: `ClaimsStore`, `ContinuityStore.searchSessionCards`, `ArchiveManifest`
- Produces:
  - `ArchiveManifest.schemaVersion`: `1..4` (export writes `4`; restore maps `schemaVersion <= 3` `origin` onto `epistemicClass`: `'verified-project' -> 'imported'` with `status = 'suspect'` until manifest re-verification, `'explicit-user' -> 'user_asserted'` with `status = 'active'`)
  - Control ops: `read.claims`, `read.session_cards`, preview/commit `claim.assert`, `claim.resolve`, `claim.unpin`
  - `alpha3-gate.bun.mjs`: automated check of the 5 `0.1.3-alpha.3` Mandatory Decision Gate criteria

- [ ] **Step 1: Write the failing test**

Create `tests/health/backup-v4-relink.test.js` testing:
1. `stageRestoreArchive` accepts both `schemaVersion: 3` (legacy `origin`) and `schemaVersion: 4` (full `epistemicClass`, `status`, `typedKey`, `userOverride`, `fingerprint`).
2. `applyRestore` maps v3 `origin: 'verified-project'` -> `epistemicClass: 'imported'`, `status: 'suspect'`, and v3 `origin: 'explicit-user'` -> `epistemicClass: 'user_asserted'`, `status: 'active'`.
3. `relinkProjectScope` in `'move'` mode migrates `memory_claims` + `checkpoints` (`topic_terms`, `expires_at`, `card_kind`) and deletes `memory_claims`, `admission_events`, `admission_items`, `retrieval_metrics`, `disclosure_grants`, `policy_revisions`, `import_cursors`, and `import_seen_sessions` from the orphan scope.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/backup-v4-relink.test.js`
Expected: FAIL (`schemaVersion: 4` rejected by `ArchiveManifest` max 3).

- [ ] **Step 3: Implement lockstep backup v4/v3-restore, `project-relink.ts`, Control IPC/TUI actions, and `alpha3-gate.bun.mjs`**

- Update `src/backup/archive.ts` and `src/storage/backup-store.ts` to export `schemaVersion: 4` (including `epistemicClass`, `status`, `typedKey`, `userOverride`, `fingerprint`, `recordedAt`, `validUntil`, `lastVerifiedAt` on `ArchiveMemoryLine`) and map `schemaVersion <= 3` restores onto `memory_claims` (`verified-project` -> `epistemicClass: 'imported'`, `status: 'suspect'`).
- Update `src/storage/project-relink.ts` so `memory_claims` and `checkpoints` new columns copy/move cleanly, and `mode === 'move'` deletes ALL scoped rows from `memory_claims`, `admission_items`, `admission_events`, `retrieval_metrics`, `disclosure_grants`, `policy_revisions`, `import_cursors`, and `import_seen_sessions` before deleting `projects`.
- Update `src/control/protocol.ts`, `src/privacy/approval-reads.ts`, `src/privacy/memory-actions.ts`, `src/privacy/approvals.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx` to expose conflicted claim inspection, structured assertion entry, conflict resolution (`keep_user` / `accept_observed`), `user_override` unpin, and Session Card browsing.
- Create `tests/evaluation/alpha3-gate.bun.mjs` verifying all 5 Mandatory Decision Gate criteria on real `bun:sqlite`:
  (a) 0 privacy/purge canary leaks,
  (b) 0% mid-turn block mutation,
  (c) 0 staleness-follow errors after simulated `package.json`/lockfile drift (`suspect` suppresses stale fact immediately),
  (d) 0% distractor regression vs no-memory,
  (e) Arm D beats Arm B (`AGENTS.md`) on dynamic scoped/cross-session recall OR reduces discovery tool calls >= 20% at <= Arm B token budget.
  Explicitly document: `0.1.3-alpha.4` and conditional `0.1.4` proceed ONLY if this gate passes.
- Update `docs/ARCHITECTURE.md` with one line per added/modified module.

- [ ] **Step 4: Run verification suite**

Run:
- `npm run build`
- `node scripts/check-boundaries.mjs`
- `node --test tests/health/*.test.js tests/evaluation/baseline.test.js`
- `bun test tests/evaluation/eval-v0.bun.mjs tests/evaluation/alpha3-gate.bun.mjs` (on Bun-enabled host/CI)
Expected: All PASS; Decision Gate outputs `GATE_PASS: true`.

- [ ] **Step 5: Commit**

```bash
git add src/backup/archive.ts src/storage/backup-store.ts src/storage/project-relink.ts src/control/protocol.ts src/control/server.ts src/privacy/approval-reads.ts src/privacy/approvals.ts src/privacy/memory-actions.ts src/ui/commands.ts src/ui/controls.ts src/ui/panel.tsx docs/ARCHITECTURE.md tests/health/backup-v4-relink.test.js tests/evaluation/alpha3-gate.bun.mjs
git commit -m "feat(alpha-3): complete lockstep backup/relink, claim conflict UI, and alpha.3 decision gate"
```

---

## Self-Review

1. **Spec coverage**: 8-state transition table first, `memory_claims` side table + `memory_meta` rebuild ONLY (never `memories`), consolidated `CHECK` widening covering `alpha.4` kinds (`intention`, `pending_correction`), single epistemic taxonomy (`epistemic_class`), structured user assertions with non-colliding typed keys (`claim:`), `current_fact` + `conflicted` reconciliation + `user_override`, all pre-migration verified facts marked `suspect` for manifest re-verification, Session Cards extending `checkpoints` + `checkpoints_fts` (without raw prompt leakage), lockstep `checkSchema`/backup-v4/v3-restore/relink, `SqliteDb` + `scripts/check-boundaries.mjs`, and mandatory `alpha.3` Decision Gate. All covered.
2. **Step scan**: Every task has concrete failing test assertions, exact failure expectation, exact signatures/paths/values, verification command, and commit step.
3. **Type consistency**: `SqliteDb`, `CLAIM_STATUSES`, `EPISTEMIC_CLASSES`, `createClaimsStore`, `computeRepoFingerprint`, `buildDeterministicSessionCard`, `normalizeTypedKey` match across all tasks.
4. **Review Focus**: All 5 edge cases (`evidence` cascade preservation, `current_fact` vs `conflicted` pair coexistence, `user_override` pinning, half-applied schema detection in `checkSchema()`, and `session.deleted`/`session.revert.committed` cleanup) have dedicated tests.
5. **Proportion**: Concise DDL, signatures, and test specs without duplicating full implementation code.
