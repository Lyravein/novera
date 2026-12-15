# Novera production architecture

[Session index](START-HERE.md) · Design baseline v0.4 · 2026-12-15 · Through Stage 5 advanced (CachyOS x64)

Build one TypeScript ESM plugin for OpenCode V2. Start with OpenCode and SDK 2.5.1 on CachyOS x64. The [compatibility results](10-roadmap.md) cover fixtures. Re-run the relevant checks against the packaged product before claiming support. [Decisions A–S](01-decisions.md) define product behavior; this document defines how the parts work together.

## Runtime and ownership

```text
OpenCode server, per location                         OpenCode terminal
  events ──► admission ──► durable work ──► learning    /novera
  context ─► scoped retrieval ──► transient block          │
  health ◄── diagnostics ◄──────── shared typed RPC ◄──────┘
  private operations ◄── local owner-only IPC (Linux) / locked (remote)
                  │
  server services ──► scope + policy ──► scoped repositories
                                              │
                         local SQLite database shared by locations
```

| Boundary under `src/` | Responsibility |
|---|---|
| `server.ts`, `adapters/opencode/` | Compose per-location services. Translate SDK callbacks (`execute.after`, `session.shell.ended`, `context`) into scoped capture and transient injection, own subscriptions and dispose them on reload. |
| `tui.ts`, `ui/`, `rpc.ts` | Render Solid/OpenTUI views, share versioned request and response schemas. No storage imports. Ignore responses from earlier view revisions. |
| `control/` | Local owner-only Unix socket IPC, descriptor binding, fail-closed client verification. |
| `config/`, `scope/`, `privacy/` | Resolve effective restrictions, project and worktree identity, origin, allowed purpose and destination. Deny uncertain operations. |
| `identity/`, `memory/` | Derive one profile from applicable active preferences. Own evidence, conflicts, corrections, deletion and promotion. Keep role and capability metadata independent of model ID. |
| `retrieval/`, `continuity/` | Expand queries, rank eligible FTS5 records, gate via `canDisclose`, budget outgoing transient `<novera-reference>` blocks, checkpoint tasks, reconcile history and resume bounded imports. |
| `learning/`, `inference/`, `skills/` | Schedule reflection, choose an eligible model, validate results and version learned guidance. Manual skills remain externally owned. |
| `storage/`, `backup/`, `diagnostics/` | Implement transactions, migrations, job claims, portable ZIP export/restore, snapshots and sanitized health checks. |

Domain services depend on narrow interfaces for persistence, host evidence, model dispatch, time and approvals. Only adapters import host-specific APIs. The server composes adapters; no module assumes a process singleton or uses a mutable global current project. No separate daemon or model runtime is required. See [ARCHITECTURE.md](ARCHITECTURE.md) for the exact per-file module index.

## Startup and failure handling

1. Expose coarse readiness and active package version. Resolve server-side [paths](03-storage.md#proposed-paths) and restrictive defaults. Never locate durable data in the package cache or repository.
2. Lazy-load `bun:sqlite`. Enable foreign keys per connection, verify WAL and FTS5, and use bounded lock waits. Serialize migrations, re-read the version under the write lock and commit the version with the schema. Require a recoverable snapshot before destructive upgrades. A newer schema, invalid file or unavailable driver disables storage-dependent operations. Preserve the original file.
3. Resolve location ownership, register eligible hooks once and schedule small recovery batches. Report component health separately from storage readiness. Missing trusted interaction disables private controls, not ordinary chat.
4. On disposal, stop admission, cancel subscriptions and pending work, invalidate views and close handles. Reopened locations reclaim expired work through the database. Never assume event replay.

## Three execution paths

### 1. Current request: read only

The context callback can precede delivery. Resolve scope, current objective, agent, actual model and destination from this request. Never wait for an observation, import, reflection or network lookup. Skip unknown request purposes, including unclassified auxiliary calls.

Apply [disclosure policy](07-inference.md) and validity conditions before limiting candidates. Search scoped active rows with FTS5 and exact identifiers, rank by relevance and verified usefulness, then remove conflicts and duplicates. Current instructions win. Recheck revisions and destination before returning one transient reference block per eligible outgoing request, including continuations. Leave persisted history and native compaction untouched. On uncertainty, contention or exhausted budget, return no addition.

Start without a result cache. Target warm p95 below 50 ms at 10,000 records and normally 0–600 tokens. Bound synchronous queries and measure host responsiveness; a JavaScript timeout cannot interrupt a blocking SQLite call. See [benchmark targets](07-inference.md#targets-to-benchmark-not-measured-performance).

### 2. Learning: asynchronous and resumable

1. Resolve the owning location and source independently of callback order. Discard disallowed fields before logging, queuing or writing. Commands, ambiguous prompts and synthetic activity cannot establish user preferences. Exclude Novera's own output.
2. In one short transaction, check forgotten-source exclusions, insert a unique eligible observation and schedule its work. Live delivery and history use the same source key. Trace forked evidence to the original when possible; uncertain copies add no independent support.
3. Claim one learning job across locations with an expiring database lease. Run extraction or optional reflection outside transactions. Recheck policy before dispatch. Retry transient failures within limits; defer unavailable inference. Never repeat a call with uncertain cost automatically.
4. Validate the result against evidence and current policy. Execution success alone is not task success. Commit only if the lease generation, source eligibility and revisions still match. Update evidence, memory, search index and job completion together. Emit an empty change notification after commit.
5. Repeated independent successes can promote a procedure or [learned skill](05-learning.md). Regressions demote or revert owned versions. Keep uncertain claims out of retrieval. Automatic maintenance cannot grant permissions.

Example: two locations observe the same failed build. Only the owner admits it. A later passing test supports a project-specific fix. Retrying the job adds no second vote. A different repository cannot retrieve the internal command. Only a separately validated abstraction may become global.

### 3. User controls: separate authority

Shared RPC exposes only versioned health and readiness. The dashboard can open without model inference. Private browsing requires a verified viewer and private response path. Mutations require approval bound to the reviewed plan and current revisions. OpenCode 2.5.1 exposes no host-mediated private channel or caller identity. On Linux, Slice 1B-1 uses a local owner-only Unix socket adapter (0700/0600) with fail-closed client checks; shared RPC, remote `--server` clients, paired web/mobile clients, and unverified platforms remain locked. Follow the [authorization contract](08-doctor.md#trusted-interaction-contract). A model disclosure grant is separate from editor access.

## Persistence invariants

Use the [logical schema](03-storage.md#logical-schema) with these constraints. Introduce tables through ordered migrations as their owning features ship.

| State | Transaction or consistency rule |
|---|---|
| Projects and scopes | Internal UUIDs identify projects. Bind worktrees and sessions explicitly. A matching remote never joins clones. Require scope on every repository operation, including search, counts and deletion. |
| Observations and evidence | Unique original source identity per owning scope and signal kind. A separate relationship links one observation to multiple claims. Count independent tasks, not callback deliveries. |
| Memories and FTS | Stable memory ID, revision, validity, source restrictions and status. Index only sanitized active text. Supersede and de-index old claims atomically. Resolve the profile from these same records. |
| Jobs and cursors | Unique work key, attempt count, lease generation, expiry and progress. Advance the import cursor with accepted work or deliberate skips. Freeze the initial 30-day window once. |
| Policy and exclusions | Persist policy revisions, revocable destination grants and minimal scoped exclusions locally. Block retrieval and pending work at deletion, invalidate dependent material and apply [purge rules](07-inference.md#retention-and-deletion). |
| Checkpoints and skills | Revision per scoped task and version per owned skill. SQLite holds authoritative content. Stage derived files outside discovery; publish only validated active versions and reconcile interrupted publication before use. |

[ZIP restore](09-backup.md) validates and stages before changing live state. Preserve local restrictions and exclusions, invalidate outstanding work, rebuild derived indexes and verify scoped retrieval before resuming. Never import approvals or disclosure grants. A failed plugin update can report a different installed and active version; never infer schema compatibility from the CLI listing.

## Implementation order

| Slice | Deliverable and exit test |
|---|---|
| 0A — Package and health | Build server and TUI entrypoints, shared health schema and `/novera status`. Load the packed artifact in an isolated HOME. Verify active version, unavailable server, reload cleanup and no model call. |
| 0B — Storage | Add owner-local paths, migration runner and Doctor checks. Test fresh start, concurrent location startup, restart, newer schema, corrupt file preservation and missing driver. |
| 1A — Scoped memory | Exercise admission, evidence, FTS and transient retrieval with synthetic records. Verify duplicates, delayed events, conflicting corrections, deletion during work, two projects and model switches. |
| 1B-1 - Local private controls | Linux `0700`/`0600` owner-only Unix socket IPC, schema v3, secret filter, preview/commit approval engine, disclosure grants, and TUI dialogs (`/novera memory`, `remember`, `edit`, `forget`, `grants`). Passed on CachyOS x64; remote/paired clients remain locked. |
| 1B-2 - ZIP portability & gate | Zero-dependency ZIP export/restore, archive-hash preview/commit binding, zip-slip/corruption/secret rejection, pre-restore `VACUUM INTO` snapshot, preserved exclusions/grants, and PTY `/novera backup`/`restore`. Passed on CachyOS x64. |
| 1C - Live capture & retrieval | Verified project-fact capture (`execute.after`, `session.shell.ended`), FTS5 alias expansion, `canDisclose`-gated `<novera-reference>` transient injection, and reload cleanup (`tests/integration/live-stage1.py`). Passed on CachyOS x64. |
| 2 - Continuity | Schema v4 (`checkpoints`, `import_cursors`, `import_seen_sessions`), compaction/interruption checkpointing, git worktree isolation, model-switch budget recomputation, bounded 30-day historical import, and TUI `/novera handoff`, `resume`, `import` (`tests/integration/live-stage2.py`). Passed on CachyOS x64. |
| 3 - Adaptive learning | Schema v5 (`learning_settings`, `episodes`, `procedures`, `procedure_evidence`, `learning_jobs`, `proactive_notices`), inference selector (`auto`/`custom`/`local`/`offline`), leased reflection worker, conflict quarantine, failure invalidation, retention sweep, deduplicated proactive assistance, and TUI `/novera settings`, `reflect`, `learn` (`tests/integration/live-stage3.py`). Passed on CachyOS x64. |
| 4 - Skill evolution | Schema v6 (`skill_settings`, `skills`, `skill_versions`, `skill_evaluations`, `skill_companions`), `novera-*` draft validation, duplicate rejection, `skills/staging/` & `skills/learned/` publication, `ctx.skill.transform` wiring, regression rollback/disable, manual-skill companions, and TUI `/novera skills` (`tests/integration/live-stage4.py`). Passed on CachyOS x64. |
| 5 - Advanced | Schema v7 (`retrieval_metrics`), bidirectional Indonesian-English expansion, weighted relevance ranking, optional read-only Graphify integration, sanitized `/novera stats` & `report`, baseline evaluation harness (`tests/evaluation/baseline.test.js`), 10,000-record warm FTS5 `p95 = 25 ms` benchmark (`tests/integration/live-stage5.py`), and platform matrix (`linux-x64` verified; non-Linux unverified/locked). |

Investigate trusted interaction and direct prompt origin early. They are independent: a trusted editor would not prove authorship of ordinary messages. Without reliable attribution, skip ambiguous preference learning. Without trusted interaction, do not declare the memory MVP complete.
