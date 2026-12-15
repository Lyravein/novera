# Runtime, storage and data model

[Session index](START-HERE.md) · Linux x64 recommendation: `bun:sqlite` + FTS5 + WAL.

## Driver assessment — 2026-12-15

**Recommendation: test `bun:sqlite` first.** The [active Linux server](02-opencode.md#active-server-evidence--2026-12-15) embeds Bun. Its native driver would avoid additional binaries, install scripts and a separate runtime. Keep the import lazy and server-only so a missing module can trigger limited mode. Select one driver after testing; do not change backends automatically on database errors.

| Candidate | Distribution evidence | Assessment |
|---|---|---|
| [`bun:sqlite`](https://bun.sh/docs/runtime/sqlite) | Host-provided; no additional driver package. Bun documents static SQLite on Linux/Windows and system SQLite on macOS. | First choice for this build. Synchronous operations can block the server. Verify FTS5 and WAL sidecar behavior per platform. |
| [`node:sqlite`](https://bun.sh/docs/runtime/nodejs-compat#node-sqlite) | No additional driver package if exposed. Current Bun docs describe compatibility with the [Node API](https://nodejs.org/api/sqlite.html). | Comparison candidate. Bun documents synchronous backup. This interface may share the same SQLite limitations; a separate Node installation is out of scope. |
| [`@sqlite.org/sqlite-wasm` 3.55.0-build1](https://unpkg.com/@sqlite.org/sqlite-wasm@3.55.0-build1/README.md) | [Registry](https://registry.npmjs.org/@sqlite.org%2fsqlite-wasm/3.55.0-build1): Apache-2.0, 2,472,459 bytes unpacked. | Package documents in-memory only on Node. No verified Bun file persistence or locking. Defer unless a durable filesystem implementation is demonstrated; FTS5 and startup cost unknown. |
| [`better-sqlite3` 13.2.0](https://registry.npmjs.org/better-sqlite3/13.2.0) | MIT, 27,782,215 bytes unpacked, targets Node ≥22. [Package files](https://unpkg.com/better-sqlite3@13.2.0/?meta) include Linux glibc/musl, Darwin and Windows x64/ARM64 prebuilds. | Reserve candidate. Binary presence does not prove Bun addon compatibility or packaged loading. Reject any path requiring a compiler, Python or manual setup. |

Sizes exclude dependencies and are not startup measurements. Built-ins require no driver redistribution; [SQLite is public domain](https://sqlite.org/copyright.html). Both built-ins passed on CachyOS x64. Linux ARM64, macOS ARM64/x64, Windows x64 and WSL2 remain unverified.

## Packaged server tests

**PASS — 2026-12-15, CachyOS x64, ext4.** Run `python3 tests/probe/run.py` as an ordinary user on the target host. The [runner](../tests/probe/run.py) uses Python and npm for development only. It installs an npm tarball with scripts disabled, points a temporary global config at the installed directory and checks server PID before reload. The server PATH excludes standalone runtimes, compilers and SQLite CLI. The [server plugin](../tests/probe/server.js) runs in OpenCode 2.5.1 with SDK 2.5.1, Bun 1.4.5 and SQLite 3.54.1 for both imports. The runner removes temporary files on exit.

| Initial sample (ms) | bun:sqlite | node:sqlite |
|---|---:|---:|
| Import | 0.035 | 0.104 |
| Total through open, compile options and WAL setup | 4.716 | 4.374 |
| Prepared FTS5 query p95 (200 calls, two hits) | 0.019 | 0.023 |
| Writer contention (10 ms timeout) | 10.784 | 10.365 |
| VACUUM INTO during an open write transaction | 4.225 | 3.608 |

Both passed BM25 ordering, commit/rollback, read isolation, second writer retry after release, snapshot restore and integrity checks. Reload closed handles and delivered one synthetic process event per setup. SIGKILL interrupted 502 pending rows per database with 2,336,072-byte WALs. After restart all 1,003 committed rows matched the index, no pending rows survived and SQLite and FTS integrity checks passed. Read-only writes, inaccessible files, malformed files and a missing module produced caught errors; protected fixtures remained byte-identical and the server responded.

One launch through CLI info/plugin/agent requests took 974 ms baseline, 961 ms with probe, 997 ms on recovery. Order and cache effects prevent isolating startup overhead. These are operation timings, not concurrent API latency. Prefer the native Bun interface for simplicity, not a speed claim. Keep synchronous waits short. Separate-process writer stress, power loss, clean-machine registry install, actual OpenCode hook duplication and product Doctor behavior remain outside this probe.

## Slice 0B — Storage and Doctor

**PASS — 2026-12-15, CachyOS x64, OpenCode 2.5.1.** `npm test` builds the package and runs the [isolated host suite](../tests/health/run.py). Two concurrent location requests reported ready. The new directory and database had modes 0700 and 0600. Location reload and server restart preserved a single migration record. SQLite integrity passed. A version-99 database and a malformed file remained byte-identical after separate service launches. The [Node test](../tests/health/server.test.js) covers missing `bun:sqlite` outside the host.

The [server storage module](../src/storage/index.ts) uses `$XDG_DATA_HOME/novera/novera.db` or `$HOME/.local/share/novera/novera.db`. It checks foreign keys, temporary FTS5 and WAL, uses a 50 ms busy timeout and rechecks schema under `BEGIN IMMEDIATE`. Version 1 bootstraps only the migration ledger. Add consistent snapshots before shipping an upgrade. `/novera doctor` reports the location's startup result, not a live integrity scan. Reload after correcting a startup failure. RPC returns only fixed diagnostic categories and package health.

## Slice 1A — Synthetic scoped memory

Schema v2 adds [scoped observations, evidence, revisions and FTS5](../src/storage/memory.ts). The internal API assumes an already resolved project UUID and original source, task and monotonic revision. Only normalized runner and package manager values are admitted. Equal-revision disagreement hides the fact until newer verification. Forget removes all revisions, blocks known sources including pending work and invalidates outstanding commits in that scope. Pending receipts hold IDs and fact types only; durable scheduling and cleanup are future work.

`npm test` runs a [synthetic fixture](../tests/health/memory.js) against two connections inside the isolated packaged host. It exercises duplicate deliveries, out-of-order corrections, independent projects, transient retrieval, route changes, deletion and replay. The runner checks a rejected marker against database files and logs, verifies surviving evidence and FTS after restart, and tests a v1 upgrade with committed WAL data. Before upgrading, a separate reader under the writer lock uses `VACUUM INTO` to create a private sibling snapshot (`novera.db.v1.<uuid>.db`). Integrity, version and ledger are checked before publication and migration. An unwritable snapshot directory blocks the upgrade. These files are local recovery copies, not ZIP exports.

The fixture supplies ownership and destination; no host event is trusted on that basis. No model request or live memory hook is enabled. Private controls stay locked in Doctor. The [RPC contract](https://opencode.ai/docs/build/plugins/rpc/) and 2.5.1 `RpcCallContext` expose cancellation and error construction, without verified viewer identity. Session prompt IDs and delivery metadata do not establish direct user authorship.

## Slice 1B-1 - Schema v3 and private scoped store (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Schema v3 ([schema.ts](../src/storage/schema.ts)) adds `projects` (internal UUID mapping from host project ID, canonical root, and real path), `memory_meta` (kind, origin, timestamps), `policy_revisions`, and `disclosure_grants` with `grants_lookup`.

- [scope.ts](../src/storage/scope.ts) resolves an internal project UUID per `(host_project_id, canonical_root, directory)` and fails closed on missing or unresolvable paths without merging clones by remote URL.
- [private-memory.ts](../src/storage/private-memory.ts) implements scoped `list`, `search`, `remember`, `edit`, `forget`, and `scopeRevision` for both project UUIDs and `global` scope.
- [grants.ts](../src/storage/grants.ts) stores revocable destination/purpose/data-class grants and enforces `canDisclose` with `policy_revisions`.
- `npm test` verifies v1-to-v4, v2-to-v4, and v3-to-v4 pre-upgrade `VACUUM INTO` snapshots (`novera.db.v1.*.db`, `novera.db.v2.*.db`, `novera.db.v3.*.db`, mode `0600`) with integrity, version, and migration-ledger checks before schema upgrade.

## Stage 2 - Schema v4 and continuity tables (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Schema v4 ([schema.ts](../src/storage/schema.ts), [continuity-store.ts](../src/storage/continuity-store.ts)) adds:

- `checkpoints`: strict table keyed by `(scope, session_id)` and indexed by `(scope, worktree, status, updated_at)`, storing sanitized structured handoff fields (`goal`, `current_state`, `completed_work`, `decisions`, `blockers`, `open_tasks`, `next_steps`, `memory_refs`, `model_id`, `resumed`, monotonic `revision`) without raw transcripts.
- `import_cursors` and `import_seen_sessions`: per-scope frozen 30-day bootstrap window (`mode`, `window_start`, `window_end`, `next_cursor`, `status`, processed/skipped/imported counters) and deduplicated seen-session ledger.

## Stage 3 - Schema v5 and adaptive learning tables (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Schema v5 ([schema.ts](../src/storage/schema.ts), [learning-store.ts](../src/storage/learning-store.ts)) adds:

- `learning_settings`: per-scope `inference_mode` (`auto`, `custom`, `local`, `offline`), `custom_model`, `paused`, and `local_only_disclosure`.
- `episodes`: sanitized failure-to-recovery episode records keyed by `(scope, source)` with no raw transcripts or tool output.
- `procedures` and `procedure_evidence`: versioned procedure states (`candidate`, `active`, `quarantined`, `invalidated`, `archived`) with distinct-task evidence deduplication (`verified_tasks`, `reuse_successes`, `reuse_failures`).
- `learning_jobs` and `proactive_notices`: single-concurrency leased reflection/retention job queue and per-task proactive suggestion deduplication ledger, plus v4-to-v5 pre-upgrade `VACUUM INTO` snapshot verification.

## Stage 4 - Schema v6 and skill evolution tables (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Schema v6 ([schema.ts](../src/storage/schema.ts), [skill-store.ts](../src/storage/skill-store.ts)) adds:

- `skill_settings`: per-scope `evolution_mode` (`automatic`, `semi-automatic`, `manual`).
- `skills`, `skill_versions`, and `skill_evaluations`: `novera-*` learned skill metadata, full version history capped at active plus 5 previous versions, and evaluation outcomes triggering automatic rollback or disable on regression.
- `skill_companions`: SHA-256 fingerprint-bound companion guidance for manual skills (`active`, `needs_revalidation`, `suspended`), plus v5-to-v6 pre-upgrade `VACUUM INTO` snapshot verification and owner-only `skills/staging/` and `skills/learned/` directories under `$XDG_DATA_HOME/novera/`.

## Stage 5 - Schema v7 and retrieval telemetry (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Schema v7 ([schema.ts](../src/storage/schema.ts), [metrics-store.ts](../src/storage/metrics-store.ts)) adds `retrieval_metrics` (indexed by `(scope, day_bucket, created_at)`), recording strictly numeric latency, token estimates, slow-skip flags, and source counters without prompts, paths, or memory text, with `v1-to-v7` through `v6-to-v7` pre-upgrade `VACUUM INTO` snapshot verification.

### Verification checklist

1. Load the installed package with `@opencode/plugin@2.5.1`. Record server build, OS, architecture, runtime versions and independent import results. Confirm no external runtime, SQLite CLI or build tools are needed.
2. Record `sqlite_version()` and compile options. Create an FTS5 table, insert synthetic documents, execute `MATCH` and verify expected [BM25 ordering](https://sqlite.org/fts5.html#the_bm25_function). Check commit and forced rollback across both memory and index rows.
3. Close, reload the plugin and restart the isolated server. Reopen the same file, verify committed results and check for duplicate listeners or lingering locks.
4. Exercise two independent writers and a reader. Record actual journal mode, bounded busy handling, lost or duplicate writes, cold startup time and server latency during search, contention and snapshot creation.
5. Interrupt a disposable writer mid-transaction. Reopen, check integrity and index consistency, then restore a snapshot taken under load. Simulate unavailable imports, read-only paths and corrupt copies: OpenCode must remain usable and existing data must not be replaced.

Markdown is suitable for skills and export, not transactional ranking. JSON plugin storage lacks FTS5. Vector databases and embeddings are outside current scope. A single verified driver is preferable to shipping several without need.

## Proposed paths

- Linux global registration: `~/.config/opencode/opencode.json`; optional overrides: `~/.config/opencode/novera.json`. Respect XDG and platform-specific directories.
- `~/.local/share/novera/novera.db` plus `skills/learned/` and backups. Resolve on the server. Keep data out of project repositories.
- Linux local control runtime directory: `$XDG_RUNTIME_DIR/novera/` (fallback `$XDG_DATA_HOME/novera/run/` or `$HOME/.local/share/novera/run/`, mode `0700`) for ephemeral `0600` Unix sockets and `0600` instance descriptors.
- Only persist non-default preferences on user edits. Validate overrides and schema versions. Project settings cannot relax global privacy restrictions.

## Logical schema

| Entity | Key data |
|---|---|
| projects, project_aliases | Internal UUID, host project ID, canonical root, workspace/worktree, normalized VCS signals |
| memories | ID, scope, project, kind, fact key, text, confidence, importance, status, validity interval, supersedes, last validation |
| evidence | Memory ID, origin, agent, independent task, session/message reference, outcome, idempotency key |
| memory_fts | Rebuildable sanitized search text linked to memories |
| checkpoints | Project, worktree, session, revision, structured handoff |
| skills, skill_versions | Owner, scope, active version, content hash, evidence, evaluations, previous version |
| jobs, metrics | Unique work key, progress, retry limit, aggregates without raw payloads |

The [production baseline](11-architecture.md#persistence-invariants) selects `bun:sqlite` with WAL and FTS5 for the tested Linux host. The server owns access. Enforce scope on every operation. Use versioned migrations, short writes, bounded contention handling and atomic memory/index updates. Revalidate journal behavior and consistent snapshots on each new platform.

Missing backend: disclose limited mode, use transient state only where safe. Corrupt or inaccessible existing DB: stop writes, preserve original, offer recovery in Doctor. Never silently create a replacement and split history.
