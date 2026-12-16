# Novera 0.1.x Design Specification

Status: Revised draft design spec (incorporating architectural review; pending owner approval on Decisions #1, #2, #4, #5, and #6)
Date: 2026-12-16
Scope: Prove and harden Novera inside OpenCode (`0.1.x`), while keeping core domain boundaries ready for multi-host MCP expansion in `0.2`.

---

## 1. Intent and the Why

Novera is a local-first memory, continuity, adaptive learning, and skill evolution engine for AI coding agents. Its purpose is to unify two capabilities that currently exist only as separate, disconnected plugins in the ecosystem:

1. **Selective, lifecycle-aware memory**: automatically deciding *when* to remember, *what* belongs in short-term vs long-term memory, capturing user preferences and verified project facts, and carrying relevant context from past sessions/conversations into new sessions without drowning the prompt in raw transcripts.
2. **Hermes-style self-development**: learning from execution mistakes and recoveries, evolving repeated verified patterns into procedures/runbooks and user-approved skills.

The owner actively works across three coding environments: **OpenCode**, **Antigravity**, and **VS Code (Copilot)**, with future interest in Claude Code and Codex. Rather than building cross-host adapters before the memory and learning loop is reliable, the owner chose to **prove and mature Novera inside OpenCode first (`0.1.x`)** and open cross-tool sharing in `0.2`.

The central question `0.1.x` must answer is:

> Does Novera help the coding agent make fewer avoidable mistakes, recover continuity across relevant sessions, and improve over time without creating stale-memory harm, privacy leaks, or unacceptable token and latency cost?

---

## 2. Goals, Non-Goals, and Anti-Goals

### 2.1 Goals (`0.1.x`)
- **Operational visibility**: zero silent crashes or silent event-stream deaths; persistent sanitized rotating JSONL operational log and honest Doctor reporting that distinguishes `server ready` from `event stream dead`, `abnormal exit`, and `wal_truncate_pending`.
- **Verifiable privacy and purge completeness**: hard-delete by ID and by content-scan across active and inactive SQLite rows, FTS5 shadow tables, WAL (on successful `TRUNCATE`, or `wal_truncate_pending` flagged by Doctor), derived tables, `skills/learned` and `skills/staging` files, and rotated JSONL logs; restore-exclusion tombstones; and timestamp-based Doctor warnings for historical snapshots and backup archives.
- **Stable, auditable admission control**: one frozen reference block per user turn, explicit abstain reason codes, normalized/coverage-floored FTS5 `bm25()` ranking, buffered idle-flushed admission tracing, and unified gating for all auxiliary surfaces entering `<novera-reference>`.
- **Epistemic claim lifecycle**: extend storage via a `memory_claims` side table (never rebuilding `memories`) and consolidated `memory_meta` migration to separate short-term vs long-term records, track unified epistemic trust/origin state, re-verify repo fingerprints on durable facts, and surface typed contradictions rather than silently overwriting user intent.
- **Cross-session continuity via Session Cards**: extend `checkpoints` (`topic_terms`, `expires_at`, and separate `checkpoints_fts`) with deterministic, non-verbatim, secret-filtered session summaries and surface relevant past sessions through the same admission controller and token budget.
- **Prospective intentions, controlled preferences, and explicit corrections**: deterministic user-authored intentions, explicit correction commands/panel actions targeting stable opaque IDs, and staged candidate preference capture.
- **Measurable value**: prove active Novera beats static `AGENTS.md` on warm convention/continuity recall or reduces discovery tool calls by a falsifiable margin, gated by a mandatory pre-gate after `0.1.3-alpha.2` (before `alpha.3` schema work) and a full gate after `0.1.3-alpha.3`.

### 2.2 Non-Goals (`0.1.x`, deferred to `0.2+`)
- Multi-host adapters (standalone `novera-mcp` server for Antigravity, VS Code Copilot, Claude Code, Codex) and dual-runtime SQLite abstraction (`node:sqlite` alongside `bun:sqlite`).
- Background daemon process (preserves the no-daemon constraint in `docs/01-decisions.md:5` and Decision P in `docs/01-decisions.md:24`, "No additional runtime installation").
- Cloud sync, shared/team memory, or model-weight training/fine-tuning.
- Vector embeddings or learned ranking unless labeled Evaluation v0 / benchmark fixtures prove lexical misses dominate (zero-overlap misses cannot surface in lexical traces alone).
- macOS native support in `0.1.x` (explicitly marked `locked` consistently across `src/diagnostics/platform.ts`, `src/storage/fs-guard.ts`, Doctor output, and docs).
- OpenCode V1 support (the codebase targets OpenCode V2 `@opencode/plugin@2.5.1` only).

### 2.3 Anti-Goals (failure even if technically functional)
- Storing secrets, credentials, raw prompt text, raw shell arguments/outputs, raw error messages, or raw conversation transcripts in storage, trace, checkpoints, or logs.
- Polluting prompts with stale facts, temporary workarounds promoted as permanent rules, or lexically similar distractors (abstaining is better than noisy injection).
- Silently overwriting explicit user assertions or preferences with automated probes.
- Fabricating learning credit from mere exposure, assistant self-citation, or unattributed command success.

---

## 3. Constraints and `0.2` Readiness Boundaries

- **Existing stack**: TypeScript ESM (`src/`), SQLite + FTS5 + WAL (`bun:sqlite` in `0.1.x`), and `@opencode/plugin@2.5.1`.
- **Decoupled core for `0.2` portability**:
  - Domain modules (`src/storage/`, `src/learning/`, `src/continuity/`, `src/retrieval/`, `src/privacy/`, `src/skills/`, `src/diagnostics/`, `src/integrations/`, `src/backup/`, `src/inference/`, `src/control/`) must NOT import `@opencode/*` host types. Only `src/adapters/opencode/`, `src/server.ts`, `src/tui.tsx`, `src/gui.tsx`, `src/rpc.ts`, `src/ui/`, and `src/gui/` may depend on OpenCode types.
  - Move existing structural host message parsing out of `src/continuity/bootstrap.ts` and `src/continuity/checkpoint.ts` into `src/adapters/opencode/` so domain modules consume normalized host-agnostic DTOs.
  - Enforce this boundary with an automated boundary check script (`scripts/check-boundaries.mjs`) run during build/test.
  - New stores and modules added in `0.1.x` must code against a minimal `SqliteDb` interface (`query`, `run`, `exec`, `runImmediate`) in `src/storage/db.ts` rather than importing `bun:sqlite` directly, enabling `0.2` `node:sqlite` portability and `node --test` SQLite unit testing.
- **Modular layout**: Prefer files around 150-400 lines; review splitting above 500 lines. Update `docs/ARCHITECTURE.md` with one line per module whenever modules are added, removed, or change responsibility.
- **UI surface order**: New panel and command features land in Control IPC (`src/control/`) and TUI (`src/ui/`) first; Desktop GUI (`src/gui/`) follows once data shapes stabilize.
- **Privacy boundary**: No raw prompts, file paths, command arguments, stdout/stderr, error messages, secrets, low-entropy hashed query tokens, or memory IDs in the rotating JSONL operational log. Do NOT put cross-store correlation IDs in the operational log that link log lines to `admission_items` memory IDs. Local owner-only IPC views (`why-empty`, `near-miss`) may inspect sanitized candidate counts, gate outcomes, and opaque IDs without storing raw query text.

---

## 4. Approaches Considered

### Approach A: Shared Core + Shared SQLite + OpenCode Plugin + MCP Server in `0.1.x`
- Split core from `bun:sqlite`, support `node:sqlite` immediately, and ship `novera-mcp` alongside the OpenCode plugin so OpenCode, Antigravity, and VS Code (Copilot) share `novera.db` in `0.1.x`.
- **Pros**: Immediate cross-tool coverage across all three daily tools without a daemon.
- **Cons**: Upfront dual-runtime SQLite maintenance, cross-process write-locking pressure, and weaker non-hook capture in MCP hosts before the core admission/learning brain is even verified.

### Approach B (Selected by Owner): Mature Inside OpenCode First (`0.1.x`), Expand Cross-Host in `0.2`
- Execute the `0.1.x` hardening, admission control, claim model, session cards, and evaluation spine inside OpenCode V2 first, while keeping core domain interfaces decoupled for `0.2` MCP + `node:sqlite` expansion.
- **Pros**: Lowest technical risk, fastest iteration inside the richest lifecycle hook host (OpenCode V2), and empirical baseline proof before adding multi-host surface area.
- **Cons**: Antigravity and VS Code (Copilot) wait until `0.2`; requires discipline and automated boundary checks not to leak OpenCode assumptions into core domain modules during `0.1.x`.

### Approach C: Local Background Daemon + Thin Host Clients
- Run a persistent local daemon (`novera-daemon`) owning SQLite and background workers, with OpenCode, Antigravity, and VS Code acting as thin IPC clients.
- **Pros**: Zero SQLite multi-writer contention and centralized background consolidation.
- **Cons**: Violates the no-daemon architecture in `docs/01-decisions.md:5`, adds cross-OS daemon lifecycle, auto-start, and local auth complexity.

---

## 5. Core System Design

### 5.1 Two Loops, Two Clocks
Novera separates the online read path from the offline write path:

- **Online read path (Admission)**:
  - Runs on admission triggers (new substantive user message, first turn of session, first turn after compaction, scope shift, model budget change, or hard invalidation of an injected item).
  - Must be fast, bounded, and strictly read-only with respect to SQLite during the hot path (metrics and admission trace events are buffered in memory and flushed asynchronously or at idle, never blocking `context` hooks on write locks).
  - Decides what enters `<novera-reference>` or abstains.
  - Freezes the rendered block per user turn; routine tool continuations reuse the frozen block byte-for-byte.
- **Offline write path (Capture, Session Cards, Consolidation, Retention, Purge)**:
  - Runs on explicit user commands, verified command/tool outcomes, session lifecycle boundaries (`session.execution.interrupted`, `session.compaction.ended`, `experimental.idle`, `session.deleted`, `session.revert.committed`), or bounded resumable idle maintenance coordinated via per-scope SQLite leases.
  - Turns evidence into state transitions under deterministic gates.
  - Retrieval must never mutate the strength, confidence, or rank of the record it retrieved ("exposure is not evidence").

### 5.2 Memory Lifecycle (Short-Term vs Long-Term) and Session Cards
To fulfill selective automatic memory without polluting future sessions:

- **Short-term memory (bounded TTL / auto-fade)**:
  - Active workarounds (e.g., temporary flags/hardcodes), in-progress checkpoints and Session Cards, unconfirmed learning candidates, and generic notes (disabled for automatic retrieval by default unless evaluation proves value).
  - Automatically expires or archives when unconfirmed or after TTL/consumption.
- **Long-term memory (persists across sessions under verification/supersession)**:
  - Explicit user decisions and preferences (no time decay; explicit supersession or forget only).
  - Verified project facts with repo fingerprints (re-verifiable against lockfiles/configs; moves to `suspect` immediately on fingerprint drift).
  - Failure lessons / anti-patterns and earned procedures/runbooks (promoted only via independent evidence or user confirmation).
  - Published skills (active runbook + validators + explicit user approval).
- **Cross-session continuity via Extended `checkpoints` (Session Cards)**:
  - Rather than writing Session Cards into `memories` (which would churn `scopeRevision`, trip revision-race aborts in `retrieveForChat`, pollute `list()` and `activeFactKeys()`, leave inactive revision rows, and lack `expires_at`), Novera extends the existing `checkpoints` table with `topic_terms`, `expires_at`, and a separate `checkpoints_fts` FTS5 index (+ triggers).
  - OpenCode V2 has no `session.completed` event (`experimental.idle` fires on idle and does not fire after interruption, failure, or manual compaction per `session.d.ts:181-196`; child sessions are filtered via `ownsSession`). Session Cards are captured deterministically on `session.compaction.ended`, `session.execution.interrupted`, and `experimental.idle` (with zero LLM cost or disclosure grant).
  - **Non-verbatim field rules (anti-goal 2.3)**: automated capture NEVER copies raw prompt text or raw LLM compaction prose into `checkpoints`. Every field has an explicit deterministic source:
    - `goal`: normalized objective category and sanitized task keywords (never verbatim user prompt text; manual `/novera handoff` remains user-authored after `validateMemoryBody` filtering).
    - `current_state`: deterministic status summary from lifecycle state and tool/file categories (never raw compaction prose).
    - `topic_terms`: deduplicated normalized terms extracted from active session facts, tool categories, and sanitized query terms.
    - `completed_work` / `decisions`: structured verified tool/command outcomes and explicit user-committed decisions only.
    - `failed_attempts`: sanitized failure categories from session `episodes`.
    - `final_status`: `'completed' | 'interrupted' | 'compacted' | 'open'`.
  - When a new session starts or shifts topic, `checkpoints_fts` candidates compete through the **same** admission controller, relevance scorer, disclosure gates, token budget, and admission trace as `memories`.

### 5.3 Storage Architecture and Codebase Coupling Rules
- **Never rebuild `memories`**:
  - `evidence` has a foreign key to `memories(scope, id)` with `ON DELETE CASCADE` (`src/storage/schema.ts:13-16`), and `initialize()` runs migrations inside `BEGIN IMMEDIATE` with `PRAGMA foreign_keys=ON` (`src/storage/index.ts:132,142-152`, where `PRAGMA foreign_keys` cannot be changed inside a transaction). Rebuilding `memories` via `DROP TABLE` would cascade-delete provenance, break `restore` (which rejects `verified-project` records with zero sources), and force rebuilding `memory_fts` and triggers.
  - Because `CHECK` constraints live on `memory_meta` (`schema.ts:30-31`) rather than `memories`, claim fields live in a new side table `memory_claims` keyed by `(scope, fact)` (plus an opaque stable ID), and only `memory_meta` is rebuilt once in `0.1.3-alpha.3` (widening `kind` once to include `fact`, `preference`, `decision`, `procedure`, `note`, `intention`, `pending_correction`, or validating extension kinds in extension tables).
  - Strengthen `checkSchema()` in `src/storage/index.ts` to verify column definitions (`PRAGMA table_info`) and `CHECK` constraint definitions in `sqlite_schema.sql`, not just object names.
- **Stable opaque IDs independent of SQLite `rowid` reuse**:
  - `memories.id` is `INTEGER PRIMARY KEY` without `AUTOINCREMENT`, so deleting the max row allows SQLite to reuse its integer ID. Short opaque IDs referenced by corrections and `admission_items` must be stored or derived deterministically from `(scope, fact, revision)` or an immutable UUID/short-token in `memory_meta`/`memory_claims`, never from `memories.id`.
- **Storage scopes stay `global` and `workspace` only**: `subpackage`, `branch`, and `path` are stored as trigger/fingerprint metadata on records, not as storage scope levels.
- **Unified claim taxonomy and `memory_claims` mechanism**:
  - Unify `origin` and `epistemic_class` into one canonical epistemic field on `memory_claims` (mapping `memory_meta.origin` `'explicit-user'` -> `user_asserted`, `'verified-project'` -> `verified_observation` or `imported`, plus `agent_inferred` and `derived`) rather than maintaining two overlapping taxonomies.
  - **Slim fields (only fields with active consumers)**:
    - `opaque_id` (unique short stable token, e.g., 8-char base32/hex derived or random)
    - `epistemic_class`: `'verified_observation' | 'user_asserted' | 'agent_inferred' | 'imported' | 'derived'`
    - `status`: `'candidate' | 'active' | 'suspect' | 'conflicted' | 'quarantined' | 'invalidated' | 'retired' | 'archived'`
    - `typed_key`: nullable structured claim key using `claim:` prefix (e.g., `claim:<scope_id>:package_manager` or `claim:runner`), NEVER `fact:` (which collides with existing `exclusions.source = 'fact:${fact}'` in `private-memory.ts:192` and `bootstrap.ts:266`).
    - `supersedes_id` (nullable opaque ID), `user_override` (0/1), `fingerprint` (nullable SHA-256 hash), `recorded_at`, `valid_until` (nullable), `last_verified_at` (nullable).
    - Defer `valid_from` and full as-of queries until a named consumer requires them.
  - **Structured contradiction & `current_fact` reconciliation**:
    - Free-text `mem:<uuid>` notes have `typed_key = NULL` and never trigger false typed contradictions. Typed contradiction detection applies only to structured assertions (`/novera assert <key>=<value>` or deterministic closed-enum parser matching `runner`/`manager` patterns onto `claim:<typed_key>`).
    - Reconcile `current_fact` (`UNIQUE(scope, fact) WHERE active=1` in `schema.ts:12`) and `memory.ts:49-53` ("equal revision retires both"): when a fresh verified observation disagrees with an active `user_asserted` claim on the same `typed_key`, the `user_asserted` row remains `active=1` in `memories` with `memory_claims.status='conflicted'`, while the conflicting probe observation is stored in `memory_claims` (or an inactive/alternate claim entry) linked via `typed_key` so both alternatives surface in the panel without violating `current_fact` or silently overwriting user intent.
  - **Mandatory pre-Phase-2 state transition table**: Before writing the `0.1.3-alpha.3` migration or transition logic, publish an explicit transition table covering all 8 statuses (`candidate`, `active`, `suspect`, `conflicted`, `quarantined`, `invalidated`, `retired`, `archived`), specifying actor, trigger event, required evidence, admission behavior, rollback/recovery path, and purge behavior.
- **Lockstep coupling updates on consolidated migrations**:
  - Consolidate migrations to minimize `createSnapshot()` churn:
    - `0.1.3-alpha.1a`: single migration adding `novera_meta` and `scheduler_leases` plus explicit-row `skill_settings` backfill.
    - `0.1.3-alpha.1b`: single migration adding `restore_exclusions`.
    - `0.1.3-alpha.2`: single migration adding `admission_events` and `admission_items`.
    - `0.1.3-alpha.3`: single consolidated migration rebuilding `memory_meta` (widening `kind` once), adding `memory_claims`, adding `checkpoints` continuity columns (`topic_terms`, `expires_at`) + `checkpoints_fts`, and marking pre-migration `verified-project` rows `suspect`.
    - `0.1.3-alpha.4`: extension tables (`intentions`, `intention_triggers`, `pending_corrections`) validated in code without another `memory_meta` rebuild.
  - `src/backup/archive.ts` and `src/storage/backup-store.ts` hardcode `schemaVersion` and kind/origin enums; bump and update them in lockstep, and define explicit restore mapping from `schemaVersion <= 3` archives (`verified-project` -> `epistemic_class='imported'`, `status='suspect'` until manifest re-verification; `explicit-user` -> `epistemic_class='user_asserted'`, `status='active'`).
  - `src/storage/project-relink.ts` copies explicit columns and deletes from a hardcoded table list on `mode === 'move'` (currently omitting `retrieval_metrics`, `import_cursors`, `import_seen_sessions`, `disclosure_grants`, `policy_revisions`). Every new or altered table must explicitly define its relink policy (copy, move, delete, or leave scoped).
- **Historical import tagging and backfill**:
  - Currently `src/storage/memory.ts` (`prepare()`) writes no `memory_meta` row for live-captured verified facts (relying on NULL fallback in `private-memory.ts:40` and `backup-store.ts:109`), and both `bootstrap.ts:272` and `lifecycle.ts:156,231` use `deterministicUuid('tool'|'shell', ...)`, making historical vs live pre-migration rows indistinguishable.
  - Fix in `0.1.3-alpha.3`: `prepare()` must write explicit `memory_meta` and `memory_claims` rows on live capture; all pre-migration `verified-project` rows are marked `status='suspect'` during migration and re-verified by the `0.1.3-alpha.3` manifest check; new `bootstrap.ts` imports are tagged `epistemic_class='imported'`.

### 5.4 Phased Execution Plan (Authoritative Release Sequence)

#### `0.1.3-alpha.1a`: Operational Visibility, Guardrails, and Live Payload Audit
- **Bounded rotating JSONL operational log**: Extend `src/diagnostics/logger.ts` to write rotating JSONL logs outside SQLite (`<dataDir>/logs/novera-ops.jsonl`, 2 files x 512 KB, `0o600`). Allowed fields: timestamp, version, component enum, event enum, result/reason code, errorCode, durationMs, numeric counts, opaque session hash. Forbidden: prompts, memory bodies, file paths, raw arguments, stdout/stderr, raw error messages, secrets, memory IDs, query tokens, or correlation IDs linking to `admission_items`.
- **Silent failure elimination**: Remove silent `catch {}` blocks in `src/adapters/opencode/lifecycle.ts` (critically `ctx.event.subscribe` outer `.catch(() => {})` at line 385), `src/storage/index.ts`, and `src/control/server.ts`. Log sanitized component + error/reason codes. Update `src/rpc.ts` (`doctor`) and `src/diagnostics/platform.ts` to surface `eventStream` (`active` | `dead` | `unavailable`), `lastDegradedCode`, `abnormalExit`, and `walPending`, distinguishing `server ready` from `event stream dead`.
- **Startup/shutdown & abnormal exit**: Record `startup` and `shutdown_clean` markers in the operational log and flag prior abnormal exit in Doctor when a clean shutdown marker is missing.
- **OpenCode V2 payload audit (live)**: Run an explicit payload audit against live OpenCode 2.5.1 verifying: `prompt` hook `messageID` (`session.d.ts:14-20`), `context` message IDs and trailing message role, `session.shell.ended`, `tool.hook('execute.after')`, `ctx.vcs` branch/status, `SystemPart` cache hints, `experimental.idle` (`session.d.ts:181-196,214`), `session.deleted`, `session.revert.committed`, and plugin `dispose`. Feed the verified payload report directly into `0.1.3-alpha.2` frozen-turn design.
- **Guardrails, leases, and `busy_timeout` sequencing**:
  - Fence off unattributed procedure reuse credit in `src/learning/episodes.ts:261-277` behind an explicit flag (default `false`) so `0.1.3-alpha.1` through `alpha.3` dogfooding stops fabricating `reuse_successes`.
  - Keep `PRAGMA busy_timeout=50` on the online hot path during `alpha.1` so `metrics-store.ts` per-call writes cannot stall the OpenCode event loop for 2 seconds; apply `PRAGMA busy_timeout=2000` only on offline maintenance, migration, and purge paths.
  - Add `(pid, canonicalDirectory)` reload guard in `src/server.ts` (allowing multiple projects in one PID while preventing duplicate registrations on the same directory and releasing on `dispose()`) plus per-scope SQLite leases (`scheduler_leases`) shared by `src/learning/scheduler.ts` and `src/continuity/bootstrap.ts`.
  - Strengthen `checkSchema()` in `src/storage/index.ts` to inspect columns and `CHECK` constraints.
  - Mark macOS consistently as `locked` (`src/diagnostics/platform.ts`, Doctor, docs).
  - Migrate skill evolution default to `semi-automatic` via an explicit-row migration (`skill_settings` rows inserted as `'automatic'` for existing scopes; `updateSkillSettings` stops deleting rows on `'automatic'`; new scopes default to `'semi-automatic'`). **Owner decision note**: requires updating `docs/01-decisions.md:29` upon owner approval.
  - Introduce `SqliteDb` interface (`src/storage/db.ts`) and boundary check script (`scripts/check-boundaries.mjs`).

#### `0.1.3-alpha.1b`: Purge Completeness & Simplified Tombstones
- **Close all purge blind spots**:
  - **Defined purge units**: Support both **forget-by-ID** (`fact` / record ID) and **content-scan purge** (scrubbing/deleting matching text across active and inactive `memories`, `checkpoints`, `episodes`, `procedures`, `learning_jobs.payload`, `skills`/`skill_versions`, `skills/learned` & `skills/staging` disk files, and rotated JSONL logs).
  - **Inactive revision scrubbing**: Fix `private-memory.ts:147-156` (`edit()`) and `memory.ts:50-53` so edit-to-redact purges superseded inactive body rows and `forget()` deletes all revisions (`WHERE scope=? AND fact=?`) plus orphan observations.
  - **Non-verbatim checkpoints**: Remove raw prompt and raw LLM compaction prose copying from `src/adapters/opencode/lifecycle.ts` and `src/continuity/checkpoint.ts` (use deterministic normalized categories/terms + secret filter).
  - **Disk artifacts & snapshot pruning**: Purge `skills/learned/<scope>/<skillId>/SKILL.md` and `skills/staging/<scope>/<skillId>-v*.md`, scrub rotated JSONL logs, delete `.partial` leftovers, and prune accumulating `novera.db.v*.db` / `novera.db.pre-restore.*.db` snapshots (bounded retention).
  - **Session lifecycle purge**: Subscribe to OpenCode `session.deleted` and `session.revert.committed` in `src/adapters/opencode/lifecycle.ts` to delete/purge checkpoints, pending jobs, and unconfirmed session artifacts from deleted or reverted sessions.
- **SQLite, FTS5, and WAL purge hygiene**:
  - Enable `PRAGMA secure_delete=ON` on purge paths.
  - For FTS5, probe SQLite's `'secure-delete'` option (`>= 3.44`) at runtime, falling back to `INSERT INTO memory_fts(memory_fts) VALUES('rebuild')` when unavailable.
  - Run `PRAGMA wal_checkpoint(TRUNCATE)` after purge; if `busy !== 0` (e.g., another OpenCode window holds a read transaction), set `wal_truncate_pending` in `novera_meta` and surface it in Doctor until a subsequent `TRUNCATE` succeeds.
- **Simplified tombstones (restore-exclusion + timestamp warnings)**:
  - Remove DB-resident HMAC and closed-enum hashing.
  - Keep `bootstrap.ts` exclusions via `exclusions` (`source` and `fact:${fact}`).
  - Add `restore_exclusions` storing normalized `sha256` of purged bodies so `backup-store.ts` restore skips previously purged records (without blocking explicit future `remember` or fresh live repo observations).
  - Record `last_purge_at` in `novera_meta`; Doctor uses O(stat) `mtimeMs` comparison to flag any snapshot or `.zip` backup older than `last_purge_at`, offering a user-consented delete action (`purge.artifacts`).
- **Stop criterion**: Do not start `0.1.3-alpha.2` feature work until synthetic purge canaries across all active/inactive DB tables, FTS5 shadow tables, WAL (on successful `TRUNCATE`, plus `walPending` reporting when locked), derived rows, `skills/learned` & `skills/staging`, JSONL ops log, and restore-exclusion pass with zero leaked bytes.

#### `0.1.3-alpha.2`: Admission Control, Ranking Fixes, Evaluation v0, and Pre-Gate
- **Hot-path write elimination**: Remove `retrieval_metrics` per-call delete/count pruning from `src/storage/metrics-store.ts` (move pruning to idle maintenance), buffer `retrieval_metrics` and `admission_events`/`admission_items` in memory with idle/close flush (no synchronous writes in `context`), stop writing `proactive_notices` inside `retrieveForChat()`, and avoid calling `refreshManualSkills()` on every `context` hook when companion state is unchanged.
- **Ranking bug fixes (`src/retrieval/ranking.ts`)**:
  - Use actual SQLite FTS5 `bm25(memory_fts)` scores instead of array position (`1 / (1 + pos * 0.35)`).
  - Normalize `bm25` scores relative to the scoped query candidate set and enforce a minimum query-term coverage floor so cross-scope IDF drift and weak single-token distractors do not clear the bar.
  - Separate **selection order** (relevance + gates) from **render order** (canonical sort by kind rank + stable opaque ID, no volatile relative timestamps, short opaque IDs rendered, no mid-instruction truncation).
- **Per-turn frozen block**: Using the `alpha.1a` live payload audit (`prompt` hook `messageID` + trailing message role `user` vs `tool`), trigger retrieval only on new substantive user turns, first turn, post-compaction, scope shift, model budget shift, or hard invalidation. Routine tool continuations reuse the frozen `<novera-reference>` block byte-for-byte.
- **SQLite admission trace & abstain control**:
  - Add `admission_events` and `admission_items` tables (retention: 14 days or 5,000 events, whichever comes first; purge deletes trace references).
  - Log closed abstain reason codes (`no_candidates`, `below_threshold`, `duplicate_of_context`, `already_known`, `gate_blocked`, `budget_too_small`, `conflicted_only`, `scope_unknown`, `user_disabled`, `holdout`, `no_intent`, `disabled_by_policy`), including currently unrecorded empty returns.
  - Trace and gate all auxiliary surfaces entering `<novera-reference>` (checkpoints, proactive notices, skill companions, Graphify); any surface that cannot be traced, gated, and ablated is default-off during `0.1.x` evaluation.
  - Expose why-injected / why-empty / near-miss views over Control IPC and TUI (showing sanitized reason codes, candidate counts, gate results, and opaque IDs without storing raw prompts).
- **Evaluation v0 + Focused Live Benchmark (8-12 scenarios)**:
  - Extend `tests/evaluation/baseline.test.js` and add a SQLite-backed harness (running under Bun or `node:sqlite` via `SqliteDb`) with deterministic fixture repos (conventions, staleness, distractors) comparing Arm A (No memory), Arm B (Static `AGENTS.md`), Arm C (Shadow, eval-only), and Arm D (Novera active), measuring injection position (`system` vs latest `user` message).
  - Run a focused paired live LLM benchmark (8-12 sharp scenarios across Arms A, B, D) in `alpha.2` to measure discovery tool calls and recall before committing to `alpha.3` schema changes.
- **Mandatory Pre-Gate before `0.1.3-alpha.3`**:
  - Pass criteria: (a) 0 privacy/purge canary leaks, (b) 0% mid-turn block mutation, (c) 0 distractor regressions vs Arm A, and (d) Arm D achieves >= Arm B on warm convention recall OR reduces discovery tool calls by >=20% on warm-start scenarios.
  - **Failure policy**: If the pre-gate fails, halt `0.1.3-alpha.3` claim migration and `0.1.3-alpha.4`; simplify/re-tune retrieval, ranking, and injection placement first.

#### `0.1.3-alpha.3`: Slim Claim Model, Fingerprints, Conflict Handling, and Session Cards
- Publish the explicit 8-state claim transition table first.
- Execute the single consolidated migration: rebuild `memory_meta` (widening `kind` once), create `memory_claims`, extend `checkpoints` (`topic_terms`, `expires_at`) + `checkpoints_fts`, mark pre-migration `verified-project` rows `suspect`, update `checkSchema()`, `prepare()`, `backup-store.ts`/`archive.ts` (including v3 restore mapping), and `project-relink.ts` in lockstep.
- Add cheap manifest/lockfile repo fingerprint extraction and drift checks (lockfiles, `packageManager`, test/build scripts and config presence; never `.env` or secret files). Drift moves verified facts to `suspect` and suppresses injection until re-verified by natural tool re-observation or cheap manifest check on session start.
- Enforce structured typed contradiction policy (`conflicted` status when fresh verified observation disagrees with `user_asserted` claim on `claim:<typed_key>`, keeping `user_asserted` active and surfacing both in panel; `user_override` pins resolution until explicitly unpinned or edited).
- Implement Session Card retrieval and bounded retention on extended `checkpoints` + `checkpoints_fts` through the unified admission controller.
- **Mandatory Decision Point after `0.1.3-alpha.3`**: Verify (a) 0 privacy/purge leaks, (b) 0% mid-turn block mutation, (c) 0 staleness-follow errors after repo drift, (d) no distractor regression vs Arm A, and (e) Arm D beats Arm B on warm convention/continuity recall or reduces discovery tool calls by >=20%. If this gate fails, `0.1.4` does NOT ship and `alpha.4` is held until resolved.

#### `0.1.3-alpha.4`: User Intentions, Preferences, and Explicit Correction
- User-authored prospective intentions (`intentions` + `intention_triggers` extension tables validated in code, mandatory expiry, deterministic triggers: `next_session`, `path_touched`, `command_class`, `branch_switch`, `after_compaction`, `before_commit`), dismiss/complete via panel.
- Explicit correction command and panel action targeting stable opaque IDs (creates superseding version + state transition log; edit-to-redact purges superseded text); ambiguous pattern detections via deterministic local heuristics stage as `pending_correction` (never captured from assistant apology text).
- Controlled preference capture: explicit commands + deterministic local pattern heuristics on user turns staging candidate preferences for user confirmation in the panel (works synchronously in `offline` mode).

#### `0.1.3`: Final Release
- Promoted from `0.1.3-alpha.4` once `alpha.1a` through `alpha.4` pass all verification, purge, and Eval v0 / live benchmark gates and are verified in OpenCode dogfooding.

#### `0.1.4` (Conditional on `0.1.3-alpha.3` / `0.1.3` Trace and Eval Evidence)
- **Attribution & Consolidation Hardening**: Conservative attribution ledger (`turn.started`, `admission.decided`, `expectation.recorded`, `action.observed`, `uptake.detected`, `outcome.observed`, `correction.received`, `evidence.appended`, `state.transitioned`), ephemeral in-memory redundancy cancellation, live-verified failure classes only, deterministic signature clustering, candidate caps/TTL, quorum promotion (distinct sessions + distinct days, lower-bound confidence), reflection observation-ID lineage with LLM wording only after deterministic promotion, and purge propagation to ledger tables.
- **Full Evaluation Gate**: Automated deterministic replay gate across all 9 fixture families + expanded paired live LLM benchmark + scoring ablation.
- **Anti-Patterns & Prospective Hardening**: Anti-pattern records targeting repeat mistakes and prospective trigger precision hardening.

### 5.5 Stop / Simplify Criteria
- **Phase 0 (`0.1.3-alpha.1a`/`alpha.1b`)**: Stop all feature work if purge canary leaks private bytes on active/inactive DB rows, FTS5 shadow tables, WAL (after successful `TRUNCATE`), derived rows, `skills/learned`/`skills/staging`, JSONL ops log, or restore.
- **Phase 1 (`0.1.3-alpha.2`)**: Simplify scoring immediately if trace shows most injections are duplicate, already known, or below useful threshold; halt `alpha.3` if the pre-gate fails.
- **Phase 2 (`0.1.3-alpha.3`)**: Stop expanding claim fields if no consumer uses them in admission, conflict, or evaluation; hold `alpha.4`/`0.1.4` if active Novera fails the measurable `AGENTS.md` gate.
- **Phase 3 (`0.1.4`)**: Disable attribution automation if scripted false-credit tests (self-citation echo, redundant source, retry burst, generic test failure) fail.
- **Phase 4 (`0.1.4`)**: Disable autonomous promotion if candidate junk growth is unbounded.
- **Phase 6 (`0.1.3-alpha.4`/`0.1.4`)**: Remove prospective/anti-pattern triggers from the hot path if trigger precision causes distractor harm.

---

## 6. Calls Made on Behalf of the Owner (For Review)

1. **Storage shape for claims = `memory_claims` side table + single `memory_meta` rebuild (`#1`)**: Never rebuild `memories` (which would cascade-delete `evidence` under `ON DELETE CASCADE` and break restore). Requires owner sign-off on side-table design.
2. **Default skill evolution mode changed from `automatic` to `semi-automatic` (`#2`)**: Uses an explicit-row migration for existing scopes, stops deleting rows on `'automatic'`, and defaults new scopes to `'semi-automatic'`. **Requires owner approval to update `docs/01-decisions.md:29`.**
3. **macOS marked `locked` in `0.1.x`**: `src/storage/fs-guard.ts` currently returns `undefined` on `darwin`, while `src/diagnostics/platform.ts` mixed `locked` and `unverified`. Locking macOS consistently as a `0.1.x` non-goal avoids premature cross-OS work until `0.2`.
4. **Duplicate instance guard = `(pid, canonicalDirectory)` reload guard + per-scope SQLite scheduler lease + split `busy_timeout`**: Allows multiple projects in one PID and multiple OpenCode windows without starving other projects' maintenance or stalling the `alpha.1` hot path.
5. **Purge policy = active/inactive + content-scan + disk/log scrub + restore-exclusion + timestamp warnings (`#4`)**: Drops redundant DB-resident HMAC; uses `restore_exclusions` (`sha256` of purged text) for restore safety without blocking explicit `remember`, and O(stat) `last_purge_at` timestamp checks in Doctor to flag old snapshots/ZIPs for consented deletion.
6. **Fence unattributed procedure reuse credit early in `0.1.3-alpha.1a`**: Stops `src/learning/episodes.ts` from auto-promoting procedures on mere command success during `0.1.3-alpha.1` through `0.1.3-alpha.3` dogfooding.
7. **Live A/B/D benchmark + pre-gate moved into `0.1.3-alpha.2` (`#5`)**: Validates Novera's value against `AGENTS.md` with falsifiable criteria (warm recall or >=20% discovery tool call reduction) *before* executing the `alpha.3` claim migration.
8. **Session Cards built by extending `checkpoints` (`topic_terms`, `expires_at`, `checkpoints_fts`) (`#6`)**: Avoids churning `memories`/`scopeRevision`, polluting `list()`/`activeFactKeys()`, and duplicating retention/worktree isolation.
9. **Non-verbatim automated checkpoint/Session Card capture**: Replaces raw prompt and raw LLM compaction text copying in `lifecycle.ts`/`checkpoint.ts` with deterministic normalized categories/terms + secret filtering.
10. **Decoupled `SqliteDb` interface and host parsing boundary**: New stores code against `src/storage/db.ts` (`SqliteDb`) and `scripts/check-boundaries.mjs` enforces zero `@opencode/*` imports in domain modules, keeping `0.2` MCP + `node:sqlite` expansion clean.

---

## 7. What Is Left to the Builder

- Exact implementation of `0.1.3-alpha.1a` and `0.1.3-alpha.1b` per their dedicated implementation plans.
- Exact SQLite DDL, indexes, and buffered idle-flush logic for `0.1.3-alpha.2` and consolidated `0.1.3-alpha.3` migration (pending pre-gate pass).
- TUI layouts and keybindings for why-injected/why-empty, pending corrections, intentions, and Session Card inspection.
- Per-ecosystem repo fingerprint field sets (JS/TS, Python, Rust, Go).
- Numeric calibration of normalized `bm25` coverage floor, Session Card TTL, and candidate caps using `0.1.3-alpha.2` Eval v0 and 8-12 scenario live benchmark baselines.
