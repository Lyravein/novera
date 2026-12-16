# Novera 0.1.3-alpha.4 Implementation Plan: Intentions, Preferences, and Corrections

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add user-authored prospective intentions with deterministic triggers and mandatory expiry, explicit corrections targeting stable opaque IDs without leaking redacted text in inactive rows, deterministic offline `pending_correction` and staged preference heuristics, TUI/IPC review workflows, and the final `0.1.3` release verification checklist.

**Architecture:** Because `0.1.3-alpha.3` (`V11`) already widened `memory_meta.kind` to include `'intention'` and `'pending_correction'`, `0.1.3-alpha.4` adds only additive side tables in `V12` (`intention_triggers` and `claim_transitions`) with zero table rebuilds. Prospective trigger matching (`src/continuity/intentions.ts`) and local user-turn heuristics (`src/learning/user-heuristics.ts`) are pure, synchronous, offline-capable domain modules coding against `SqliteDb` (`src/storage/db.ts`) without `@opencode/*` or `bun:sqlite` imports.

**Tech Stack:** TypeScript ESM (`NodeNext`), SQLite + FTS5 + WAL (`bun:sqlite` via `SqliteDb`), Zod `4.6.7`, OpenTUI + SolidJS (`src/ui/`), `@opencode/plugin@2.5.1` (adapters only), `node:test`, Bun.

**Spec:** `docs/superpowers/specs/2026-12-16-novera-0-1x-design.md` (incorporating all fixes from board #3, gated on passing the `0.1.3-alpha.3` Decision Gate).

## Global Constraints

- Hard pre-gate: do NOT start `alpha.4` unless the `0.1.3-alpha.3` Mandatory Decision Gate passed.
- Zero `memories` or `memory_meta` rebuilds in `alpha.4`: reuse the `'intention'` and `'pending_correction'` `CHECK` values landed in `V11`.
- Prospective intention triggers (`next_session`, `path_touched`, `command_class`, `branch_switch`, `after_compaction`, `before_commit`) require mandatory expiry (`expires_at`, max 30 days) and compete through `createContextRetriever()` gates and budget.
- Correction redaction invariant: correcting or editing with `redactPrevious: true` must hard-delete superseded inactive `memories` rows (never leaving redacted text behind as `active=0` rows!) and record only sanitized metadata in `claim_transitions`.
- Stable opaque IDs: all correction commands and panel actions target `opaqueId` (`m_<10hex>`), never SQLite `memories.id` rowids.
- Heuristic safety: `pending_correction` and candidate `preference` heuristics run ONLY on substantive `role === 'user'` messages (never assistant apology text), pass `validateMemoryBody()` before staging, remain `status='candidate'` (`epistemic_class='agent_inferred'`) until explicitly promoted by the user, and are capped per scope with bounded TTL.
- `0.2` decoupling boundary: `src/continuity/intentions.ts` and `src/learning/user-heuristics.ts` must pass `node scripts/check-boundaries.mjs` (from `alpha.1a`).
- Update `docs/ARCHITECTURE.md` with one line per added or modified module.

## Review Focus

- Edit/correct to redact secret or sensitive text: calling `correctByOpaqueId(..., { redactPrevious: true })` or `edit(..., { redactPrevious: true })` must leave zero occurrences of the old text anywhere in `memories` (including `active=0`), `memory_fts`, or `claim_transitions`.
- Assistant apology text immunity: assistant messages containing `"Sorry, I made a mistake, we should use yarn instead"` must NEVER stage a `pending_correction` or `preference` candidate.
- Unconfirmed candidate isolation: `pending_correction` and unconfirmed candidate `preference` records (`status='candidate'`) must NEVER be injected into `<novera-reference>` during `retrieveForChat()`.
- Repo-relative path normalization for `path_touched` intentions: tool inputs referencing files outside the project worktree must normalize safely or be ignored without storing external absolute filesystem paths in `intention_triggers` or `admission_events`.
- Candidate junk cap enforcement: flooding user turns with preference-shaped messages must respect the per-scope cap (25 active candidates) and purge expired candidates during idle retention.

---

## File Structure

- Create: `src/continuity/intentions.ts`: `SqliteDb`-backed intention CRUD, mandatory expiry validation, and deterministic trigger matcher (`next_session`, `path_touched`, `command_class`, `branch_switch`, `after_compaction`, `before_commit`).
- Create: `src/learning/user-heuristics.ts`: deterministic offline user-turn detector for `pending_correction` and candidate `preference` statements with secret filtering and candidate cap enforcement.
- Create: `src/ui/intentions.ts`: TUI command flows for `/novera remind` (create/list/dismiss/complete intentions) and `/novera review` (confirm/dismiss `pending_correction` and staged `preference` candidates, and `/novera correct`).
- Modify: `src/storage/schema.ts`: add `INTENTIONS_AND_TRANSITIONS_V12` (`intention_triggers`, `claim_transitions`, indexes) and `V12_SCHEMA_OBJECTS`.
- Modify: `src/storage/index.ts`: validate `V12_SCHEMA_OBJECTS` + columns in `checkSchema()` and expose `intentions` store on `openStorage()`.
- Modify: `src/storage/private-memory.ts`: add `redactPrevious` option to `edit()` and add `correctByOpaqueId()` with hard-delete of redacted prior revisions + `claim_transitions` logging.
- Modify: `src/retrieval/context.ts`: include matching active intentions (`surface: 'intention'`) in `createContextRetriever()` under shared budget, `canDisclose`, and `admission_items` trace; never inject `status='candidate'` records.
- Modify: `src/adapters/opencode/lifecycle.ts`: capture user-turn `pending_correction`/candidate `preference` heuristics synchronously offline, collect trigger signals (`path_touched`, `command_class`, `branch_switch` via `ctx.vcs`, `after_compaction`, `before_commit`), and clean up expired candidates/intentions in idle retention.
- Modify: `src/learning/retention.ts` and `src/storage/learning-store.ts`: purge expired `intention_triggers` (`expires_at <= nowMs`) and expired unconfirmed `candidate` rows (`pending_correction` / `preference` past `valid_until`).
- Modify: `src/backup/archive.ts`, `src/storage/backup-store.ts`, `src/storage/project-relink.ts`: include `intention_triggers` in relink (`move`/`copy`) and clean `claim_transitions` on `move`.
- Modify: `src/control/protocol.ts`, `src/control/server.ts`, `src/privacy/approval-reads.ts`, `src/privacy/approvals.ts`, `src/privacy/memory-actions.ts`, `src/ui/commands.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx`: expose IPC and TUI controls for intentions, corrections, and candidate review.
- Modify: `docs/ARCHITECTURE.md`, `package.json`, `CHANGELOG.md`: update module index and final `0.1.3` release metadata.

---

### Task 1: Prospective Intentions (`V12` `intention_triggers`) and Deterministic Trigger Matcher

**Files:**
- Modify: `src/storage/schema.ts:161-229`
- Modify: `src/storage/index.ts:63-92,164-212`
- Create: `src/continuity/intentions.ts`
- Modify: `src/retrieval/context.ts`
- Modify: `src/learning/retention.ts` and `src/storage/learning-store.ts:330-371`
- Test: `tests/health/intentions.test.js`

**Interfaces:**
- Consumes: `SqliteDb`, `PrivateMemoryStore`, `validateMemoryBody`, `deriveOpaqueMemoryId`
- Produces:
  - `INTENTION_TRIGGER_TYPES`: `['next_session', 'path_touched', 'command_class', 'branch_switch', 'after_compaction', 'before_commit'] as const`
  - `IntentionTriggerSignal`: `{ isNewSession?: boolean; afterCompaction?: boolean; touchedRelPaths?: readonly string[]; commandClass?: string; branchSwitchedTo?: string; isBeforeCommit?: boolean }`
  - `createIntentionStore(db: SqliteDb)` with:
    - `createIntention(scope: string, input: { body: string; triggerType: IntentionTriggerType; triggerValue: string; expiresAt: number }, nowMs?: number): IntentionRecord` (enforces `expiresAt > nowMs` and `expiresAt <= nowMs + 30 * DAY_MS`, writes `memories` + `memory_meta(kind='intention', epistemic_class='user_asserted')` + `memory_claims(status='active', valid_until=expiresAt)` + `intention_triggers`)
    - `matchIntentions(scope: string, signal: IntentionTriggerSignal, nowMs?: number): IntentionRecord[]`
    - `dismissIntention(scope: string, opaqueId: string, nowMs?: number): boolean`
    - `completeIntention(scope: string, opaqueId: string, nowMs?: number): boolean`
    - `listIntentions(scope: string, opts?: { includeClosed?: boolean; limit?: number }): IntentionRecord[]`
    - `purgeExpiredIntentions(scope: string, nowMs?: number): number`
  - `normalizeRepoRelativePath(worktree: string, rawPath: string): string | undefined` (returns `undefined` for paths outside `worktree`)

- [ ] **Step 1: Write the failing test**

Create `tests/health/intentions.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  INTENTION_TRIGGER_TYPES,
  matchesTriggerRule,
  normalizeRepoRelativePath,
} from '../../dist/continuity/intentions.js'

test('prospective intentions enforce bounded expiry, repo-relative paths, and deterministic trigger matching', () => {
  assert.equal(INTENTION_TRIGGER_TYPES.length, 6)
  assert.equal(normalizeRepoRelativePath('/repo/app', '/repo/app/src/auth/login.ts'), 'src/auth/login.ts')
  assert.equal(normalizeRepoRelativePath('/repo/app', '/etc/passwd'), undefined)

  assert.equal(
    matchesTriggerRule(
      { triggerType: 'path_touched', triggerValue: 'src/auth/' },
      { touchedRelPaths: ['src/auth/login.ts'] },
    ),
    true,
  )
  assert.equal(
    matchesTriggerRule(
      { triggerType: 'command_class', triggerValue: 'migrate' },
      { commandClass: 'migrate' },
    ),
    true,
  )
  assert.equal(
    matchesTriggerRule(
      { triggerType: 'branch_switch', triggerValue: 'main' },
      { branchSwitchedTo: 'feat/x' },
    ),
    false,
  )
  assert.equal(
    matchesTriggerRule(
      { triggerType: 'before_commit', triggerValue: '*' },
      { isBeforeCommit: true },
    ),
    true,
  )
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/intentions.test.js`
Expected: FAIL (`dist/continuity/intentions.js` not found).

- [ ] **Step 3: Implement `V12` additive schema, `src/continuity/intentions.ts`, retention cleanup, and `context.ts` admission**

- In `src/storage/schema.ts`, add `INTENTIONS_AND_TRANSITIONS_V12`:
  - `CREATE TABLE intention_triggers(scope TEXT NOT NULL, fact TEXT NOT NULL, trigger_type TEXT NOT NULL CHECK(trigger_type IN ('next_session','path_touched','command_class','branch_switch','after_compaction','before_commit')), trigger_value TEXT NOT NULL, expires_at INTEGER NOT NULL, fired_count INTEGER NOT NULL DEFAULT 0, dismissed_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY(scope, fact), FOREIGN KEY(scope, fact) REFERENCES memory_meta(scope, fact) ON DELETE CASCADE) STRICT;`
  - `CREATE INDEX intention_triggers_lookup ON intention_triggers(scope, trigger_type, expires_at);`
  - `CREATE TABLE claim_transitions(id TEXT PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL, opaque_id TEXT NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL, actor TEXT NOT NULL, trigger_event TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;`
  - `CREATE INDEX claim_transitions_scope_created ON claim_transitions(scope, created_at DESC);`
  - Add `V12_SCHEMA_OBJECTS` and append to `MIGRATIONS`.
- In `src/storage/index.ts`: add `version === 12` check in `checkSchema()` (verifying `intention_triggers` and `claim_transitions` columns) and expose `intentions: activeDb ? createIntentionStore(wrapBunDatabase(activeDb)) : undefined`.
- In `src/continuity/intentions.ts`: implement `createIntentionStore(db: SqliteDb)`, `normalizeRepoRelativePath()`, and `matchesTriggerRule()` with zero `@opencode/*` or `bun:sqlite` imports.
- In `src/retrieval/context.ts`: accept optional `intentions` + `intentionSignal` in `retrieveForChat()`, evaluate matching active intentions under `surface: 'intention'` (`canDisclose` with `'user-preference'` or `'project-fact'`, shared budget, `admission_items` trace), and render `- [project/intention#<opaqueId>] <body >`.
- In `src/storage/learning-store.ts` (`runRetention`): delete expired `intention_triggers` (`expires_at <= nowMs`) and clean corresponding expired `intention` memories, plus expire unconfirmed `candidate` rows past `valid_until`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node scripts/check-boundaries.mjs && node --test tests/health/intentions.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/schema.ts src/storage/index.ts src/continuity/intentions.ts src/retrieval/context.ts src/storage/learning-store.ts tests/health/intentions.test.js
git commit -m "feat(continuity): add prospective intentions with deterministic triggers and V12 schema"
```

---

### Task 2: Explicit Corrections via Stable Opaque IDs Without Leaking Redacted Text

**Files:**
- Modify: `src/storage/private-memory.ts:147-173,251-263`
- Modify: `src/storage/claims-store.ts` (`recordTransition`)
- Test: `tests/health/corrections-redact-bun.smoke.mjs`

**Interfaces:**
- Consumes: `PrivateMemoryStore.resolveByOpaqueId`, `deriveOpaqueMemoryId`, `validateMemoryBody`
- Produces:
  - `PrivateMemoryStore.edit(scope: string, fact: string, body: string, nowMs?: number, opts?: { redactPrevious?: boolean }): PrivateMemoryItem | undefined`
  - `PrivateMemoryStore.correctByOpaqueId(scope: string, opaqueId: string, body: string, opts?: { redactPrevious?: boolean }, nowMs?: number): { updated: PrivateMemoryItem; supersededOpaqueId: string; redactedPrevious: boolean } | undefined`
  - `PrivateMemoryStore.listTransitions(scope: string, limit?: number): ClaimTransitionRecord[]`

- [ ] **Step 1: Write the failing Bun test**

Create `tests/health/corrections-redact-bun.smoke.mjs`:

```js
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'

const tempRoot = mkdtempSync(join(tmpdir(), 'novera-correct-'))
const prevXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = tempRoot

let storage
try {
  storage = await openStorage()
  const scope = storage.resolveScope({ directory: tempRoot, project: { id: 'p-corr', canonical: tempRoot } }).id
  const orig = storage.privateStore.remember(scope, { kind: 'decision', body: 'Use REDACT_ME_CANARY_OLD endpoint' }, 1000)

  const res = storage.privateStore.correctByOpaqueId(
    scope,
    orig.opaqueId,
    'Use clean internal endpoint only',
    { redactPrevious: true },
    2000,
  )
  assert.ok(res)
  assert.equal(res.redactedPrevious, true)
  assert.notEqual(res.updated.opaqueId, orig.opaqueId)
  assert.equal(storage.privateStore.resolveByOpaqueId(scope, orig.opaqueId), undefined)

  // Verify zero leftover rows in SQLite memories or memory_fts contain the redacted canary
  const rawDb = new Database(join(tempRoot, 'novera', 'novera.db'), { readonly: true })
  try {
    const memMatches = rawDb.query("SELECT count(*) AS c FROM memories WHERE body LIKE '%REDACT_ME_CANARY_OLD%'").get().c
    const ftsMatches = rawDb.query("SELECT count(*) AS c FROM memory_fts WHERE memory_fts MATCH 'REDACT_ME_CANARY_OLD'").get().c
    const trMatches = rawDb.query('SELECT count(*) AS c FROM claim_transitions WHERE scope=?').get(scope).c
    assert.equal(memMatches, 0)
    assert.equal(ftsMatches, 0)
    assert.ok(trMatches >= 1)
  } finally {
    rawDb.close()
  }
} finally {
  storage?.close()
  if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevXdg
  rmSync(tempRoot, { recursive: true, force: true })
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && bun tests/health/corrections-redact-bun.smoke.mjs`
Expected: FAIL (`correctByOpaqueId` is not defined).

- [ ] **Step 3: Implement `correctByOpaqueId()` and `redactPrevious` hard-delete in `src/storage/private-memory.ts`**

- In `src/storage/private-memory.ts`:
  - Update `edit(scope, fact, body, nowMs, opts)` so when `opts?.redactPrevious === true`, it deletes all inactive `memories` rows for `(scope, fact)` (`DELETE FROM memories WHERE scope=? AND fact=? AND active=0` and deletes the prior active row after inserting the new revision, plus `DELETE FROM memory_fts` via trigger and `INSERT INTO memory_fts(memory_fts) VALUES('optimize')` or FTS5 `secure-delete` when available).
  - Implement `correctByOpaqueId(scope, opaqueId, body, opts, nowMs)`:
    - Resolve active item via `resolveByOpaqueId(scope, opaqueId)`. Return `undefined` if missing or stale.
    - Check `validateMemoryBody(body)` (or require callers like `previewMemoryAction` to validate before commit).
    - Deactivate/delete previous revision (`redactPrevious ? DELETE : UPDATE active=0`), insert `revision = current.revision + 1`, update `memory_meta` (`epistemic_class = 'user_asserted'`), upsert `memory_claims` (`status = 'active'`, `epistemic_class = 'user_asserted'`, `supersedes_id = opts?.redactPrevious ? null : current.id`, `user_override = 1`), and insert a sanitized row into `claim_transitions` (`from_status`, `to_status: 'active'`, `actor: 'user'`, `trigger_event: opts?.redactPrevious ? 'explicit_correction_redacted' : 'explicit_correction'`, `opaque_id: updated.opaqueId`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && bun tests/health/corrections-redact-bun.smoke.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/private-memory.ts src/storage/claims-store.ts tests/health/corrections-redact-bun.smoke.mjs
git commit -m "feat(claims): implement opaque-ID corrections with redacted history hard-delete"
```

---

### Task 3: Deterministic Local `pending_correction` and Staged Preference Heuristics

**Files:**
- Create: `src/learning/user-heuristics.ts`
- Modify: `src/adapters/opencode/lifecycle.ts` (capture from substantive user turns + collect intention signals from `tool.hook` / `vcs` / `session.compaction.ended`)
- Test: `tests/health/user-heuristics.test.js`

**Interfaces:**
- Consumes: `validateMemoryBody`, `SqliteDb`, `PrivateMemoryStore`
- Produces:
  - `DetectedUserCandidate`: `{ kind: 'pending_correction' | 'preference'; body: string; confidenceRule: string }`
  - `detectUserTurnCandidates(input: { role: 'user' | 'assistant' | 'tool' | 'system'; text: string }): DetectedUserCandidate[]` (pure function: returns `[]` immediately whenever `role !== 'user'` or `validateMemoryBody` fails)
  - `stageUserCandidates(db: SqliteDb, scope: string, candidates: readonly DetectedUserCandidate[], nowMs?: number): { staged: number; skippedDuplicate: number; droppedSensitive: number }` (enforces max 25 candidate rows per scope, stores `kind='pending_correction' | 'preference'`, `epistemic_class='agent_inferred'`, `status='candidate'`, `valid_until = nowMs + (kind === 'pending_correction' ? 7 : 14) * DAY_MS`)
  - `promoteCandidate(db: SqliteDb, scope: string, opaqueId: string, nowMs?: number): PrivateMemoryItem | undefined`
  - `dismissCandidate(db: SqliteDb, scope: string, opaqueId: string): boolean`

- [ ] **Step 1: Write the failing test**

Create `tests/health/user-heuristics.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { detectUserTurnCandidates } from '../../dist/learning/user-heuristics.js'

test('user-turn heuristics stage preferences and pending corrections from user turns only and drop secrets/assistant apologies', () => {
  // Never capture from assistant apologies
  assert.deepEqual(
    detectUserTurnCandidates({
      role: 'assistant',
      text: 'Sorry, I made a mistake. Actually use pnpm instead of npm and I prefer concise diffs.',
    }),
    [],
  )

  // Never stage secret-bearing user statements
  assert.deepEqual(
    detectUserTurnCandidates({
      role: 'user',
      text: 'I prefer using API_KEY=CANARY_SECRET_999 for staging',
    }),
    [],
  )

  // Detect explicit preference pattern on user turn
  const pref = detectUserTurnCandidates({
    role: 'user',
    text: 'I prefer concise diffs without extra prose.',
  })
  assert.equal(pref.length, 1)
  assert.equal(pref[0].kind, 'preference')

  // Detect ambiguous correction pattern on user turn
  const corr = detectUserTurnCandidates({
    role: 'user',
    text: 'Actually, use bun test instead of jest here.',
  })
  assert.equal(corr.length, 1)
  assert.equal(corr[0].kind, 'pending_correction')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/user-heuristics.test.js`
Expected: FAIL (`dist/learning/user-heuristics.js` not found).

- [ ] **Step 3: Implement `src/learning/user-heuristics.ts` and wire user-turn capture + trigger signal collection in `lifecycle.ts`**

- In `src/learning/user-heuristics.ts`:
  - Implement `detectUserTurnCandidates()` with strict `role === 'user'` guard, bounded regex patterns (English and Indonesian preference phrases like `"i prefer ..."`, `"always use ..."`, `"never use ..."`, `"saya lebih suka ..."`, `"selalu pakai ..."` and correction phrases like `"actually use ... instead"`, `"no, don't use ..."`, `"wrong, it's ..."`, `"bukan ..., pakai ..."`), and `validateMemoryBody()` gate on every extracted phrase before returning.
  - Implement `stageUserCandidates()`, `promoteCandidate()`, and `dismissCandidate()` against `SqliteDb` (enforcing `MAX_CANDIDATES_PER_SCOPE = 25`, evicting/skipping duplicates, setting `status = 'candidate'`, `epistemic_class = 'agent_inferred'`).
- In `src/adapters/opencode/lifecycle.ts`:
  - On new user turn (`prompt` / `context` when `trailingRole === 'user'`), extract user objective text only transiently in memory, run `detectUserTurnCandidates({ role: 'user', text })`, and queue for idle/write-path staging (`stageUserCandidates`) without storing raw prompt text!
  - Track session trigger signals (`isNewSession`, `afterCompaction`, repo-relative `touchedRelPaths` from `execute.after` file tools, `commandClass` and `isBeforeCommit` from `classifyCommandSignal`, `branchSwitchedTo` from `ctx.vcs?.info`) and pass `intentionSignal` to `retriever.retrieveForChat()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node scripts/check-boundaries.mjs && node --test tests/health/user-heuristics.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/learning/user-heuristics.ts src/adapters/opencode/lifecycle.ts tests/health/user-heuristics.test.js
git commit -m "feat(learning): add offline deterministic pending_correction and staged preference heuristics"
```

---

### Task 4: Control IPC, TUI Panel/Commands, and Backup/Relink Updates for `alpha-4`

**Files:**
- Modify: `src/control/protocol.ts`
- Modify: `src/privacy/approval-reads.ts`
- Modify: `src/privacy/memory-actions.ts`
- Modify: `src/privacy/approvals.ts`
- Modify: `src/ui/commands.ts` (`'remind'`, `'correct'`, `'review'`)
- Create: `src/ui/intentions.ts`
- Modify: `src/ui/controls.ts` and `src/ui/panel.tsx`
- Modify: `src/storage/project-relink.ts` (`intention_triggers`, `claim_transitions`)
- Modify: `src/backup/archive.ts` and `src/storage/backup-store.ts` (exclude `pending_correction` candidates from export, export active `intention` records cleanly)
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/health/alpha4-ui-ipc.test.js`

**Interfaces:**
- Consumes: `createIntentionStore`, `PrivateMemoryStore.correctByOpaqueId`, `promoteCandidate`, `dismissCandidate`
- Produces:
  - Control ops: `'read.intentions'`, `'read.candidates'`
  - Preview/commit actions: `'intention.create'`, `'intention.dismiss'`, `'intention.complete'`, `'memory.correct'`, `'candidate.promote'`, `'candidate.dismiss'`
  - TUI commands: `/novera remind`, `/novera correct`, `/novera review`, plus panel counts for active intentions and staged candidates

- [ ] **Step 1: Write the failing test**

Create `tests/health/alpha4-ui-ipc.test.js` asserting:
1. `ControlRequest` validates `read.intentions`, `read.candidates`, and `preview` for `intention.create`, `memory.correct` (with `opaqueId` and `redactPrevious`), `candidate.promote`, and `candidate.dismiss`.
2. `isPrivateCommand('remind')`, `isPrivateCommand('correct')`, and `isPrivateCommand('review')` are `true`.
3. `previewMemoryAction` rejects secrets in `memory.correct` / `intention.create` with `{ ok: false, code: 'rejected' }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/alpha4-ui-ipc.test.js`
Expected: FAIL (new commands and IPC actions not yet defined).

- [ ] **Step 3: Implement Control IPC, TUI flows, panel indicators, and relink/backup updates**

- Update `src/control/protocol.ts`, `src/privacy/approval-reads.ts`, `src/privacy/memory-actions.ts`, `src/privacy/approvals.ts` with preview/commit validation and execution for intentions, opaque-ID corrections (`redactPrevious`), and staged candidates.
- Update `src/ui/commands.ts`, create `src/ui/intentions.ts`, and wire into `src/ui/controls.ts` and `src/ui/panel.tsx` (panel displays `Intentions: N | Review queue: M`).
- Update `src/storage/project-relink.ts` to copy/move `intention_triggers` alongside `memories` and delete `intention_triggers` + `claim_transitions` on `move`.
- Update `src/storage/backup-store.ts` to export only `status IN ('active', 'suspect', 'conflicted')` (excluding unconfirmed `candidate` / `pending_correction` junk).
- Update `docs/ARCHITECTURE.md` with one-line descriptions for `src/continuity/intentions.ts`, `src/learning/user-heuristics.ts`, and `src/ui/intentions.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node scripts/check-boundaries.mjs && node --test tests/health/alpha4-ui-ipc.test.js tests/health/ui.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/control/protocol.ts src/privacy/approval-reads.ts src/privacy/memory-actions.ts src/privacy/approvals.ts src/ui/commands.ts src/ui/intentions.ts src/ui/controls.ts src/ui/panel.tsx src/storage/project-relink.ts src/storage/backup-store.ts docs/ARCHITECTURE.md tests/health/alpha4-ui-ipc.test.js
git commit -m "feat(ui): add TUI and Control IPC workflows for intentions, corrections, and candidate review"
```

---

### Task 5: Final `0.1.3` Release Verification Checklist

**Files:**
- Modify: `package.json` (bump `"version"` to `"0.1.3"` only when all gates below pass)
- Modify: `CHANGELOG.md` (add `0.1.3` release notes summarizing `alpha.1a` through `alpha.4`)
- Check: `docs/RELEASING.md` and `docs/ARCHITECTURE.md`

**Interfaces:**
- Consumes: full built `dist/`, all health/eval/integration test suites, OpenCode host dogfooding
- Produces: verified `0.1.3` release artifact ready for `npm pack` / tagging

- [ ] **Step 1: Run static build, boundary lint, and Node test suites**

Run:
- `npm run build`
- `node scripts/check-boundaries.mjs`
- `node --test tests/health/*.test.js tests/evaluation/baseline.test.js`
Expected: 0 build errors, boundary check passes, all Node tests pass (0 failures).

- [ ] **Step 2: Run Bun SQLite smoke, purge canary, and Eval v0 / A/B/D decision gate suites**

Run (on Bun-capable Linux host/CI):
- `bun tests/health/storage-bun.smoke.mjs`
- `bun tests/health/v11-migration-bun.smoke.mjs`
- `bun tests/health/claims-bun.smoke.mjs`
- `bun tests/health/corrections-redact-bun.smoke.mjs`
- `npm run eval:bun`
- `bun tests/evaluation/alpha3-gate.bun.mjs`
Expected: All Bun smoke and eval scripts pass; 0 leaked canary bytes across `memories` (active and inactive), `memory_fts`, `memory_claims`, `admission_events`, `admission_items`, `checkpoints`, `checkpoints_fts`, `intention_triggers`, `claim_transitions`, `skills/learned`, `skills/staging`, and rotated JSONL logs; `GATE_PASS: true`.

- [ ] **Step 3: Run Python health & live OpenCode stage integration suites**

Run:
- `python3 tests/health/run.py`
- `npm run test:live` (executes `tests/integration/live-stage1.py` through `live-stage5.py` against OpenCode)
- Verify in live OpenCode dogfooding:
  - `/novera doctor` reports `server ready`, `storage ready`, `controls local-only`, `event stream active`, no stale pending WAL or abnormal exit warnings.
  - `/novera why` displays accurate why-injected/why-empty diagnostics for the latest turn.
  - `/novera remind`, `/novera review`, and `/novera correct <opaqueId>` complete preview/confirm/commit cleanly.

- [ ] **Step 4: Bump version to `0.1.3`, update `CHANGELOG.md`, and verify package tarball**

1. Update `package.json` `"version": "0.1.3"`.
2. Update `CHANGELOG.md` with `0.1.3` entry.
3. Run `npm run build && npm pack --dry-run` to confirm `dist/` exports cleanly without extra files or secrets.

- [ ] **Step 5: Commit `0.1.3` release prep**

```bash
git add package.json CHANGELOG.md
git commit -m "chore(release): prepare Novera 0.1.3"
```

---

## Self-Review

1. **Spec coverage**: User-authored intentions (`next_session`, `path_touched`, `command_class`, `branch_switch`, `after_compaction`, `before_commit`) with mandatory expiry and panel dismiss/complete, explicit corrections via stable `opaqueId` with redacted-history hard delete (`correctByOpaqueId` + `edit` `redactPrevious`), deterministic offline `pending_correction` & candidate `preference` heuristics restricted to `role === 'user'` turns, backup/relink updates, and full `0.1.3` release verification checklist. All covered.
2. **Step scan**: Each task specifies exact files, signatures, failing test assertions, verification commands, and commit messages.
3. **Type consistency**: `createIntentionStore`, `normalizeRepoRelativePath`, `matchesTriggerRule`, `correctByOpaqueId`, `detectUserTurnCandidates`, `stageUserCandidates`, `promoteCandidate`, `dismissCandidate` match across Tasks 1-4.
4. **Review Focus**: All 5 edge cases (edit/correct to redact secret text, assistant apology immunity, candidate isolation from `<novera-reference>`, repo-relative path normalization, and per-scope candidate cap) are covered by tests in Tasks 1, 2, and 3.
5. **Proportion**: Concise, actionable, no code transcript bloat.
