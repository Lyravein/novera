# Novera 0.1.3-alpha.2 implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admit useful context once per user turn, explain decisions locally, and measure whether active memory improves on static project instructions without weakening Alpha 1b deletion guarantees.

**Architecture:** Keep retrieval read-only. A per-location owner manages bounded pending work and a per-session reference cache. SQLite V10 stores sanitized decisions at idle or shutdown. Private Control IPC merges pending and persisted records for the TUI.

**Tech Stack:** TypeScript, SQLite FTS5 and WAL, Node test runner, Bun SQLite, OpenCode and `@opencode/plugin` 2.5.1, existing Zod and OpenTUI integration.

**Spec:** [Design sections 5.4 and 5.5](../specs/2026-12-16-novera-0-1x-design.md), [observed hook contracts](../specs/2026-12-16-opencode-v2-payload-audit.md), [Alpha 1b verification](2026-12-28-013-alpha-1b-task-6-purge-canary.md#verification-record-2026-12-28).

**Starting point:** `4fd1a87` on `alpha1b/task-6-purge-canary`. The Linux gate passed with 8 focused tests, 91 Node passes, one Windows-only skip and 35 live checks. Start implementation on a separate branch containing that commit. Preserve unrelated working files.

This revision governs execution. Use the matching task numbers in the [December 16 plan](2026-12-16-013-alpha-2-admission-ranking-and-eval.md) for the full starting fixtures and type declarations. Apply the corrections below first. Report the design minimum and the December 16 performance checks separately. Both must pass before Alpha 3.

## Global constraints

- Keep the existing package version, dependency set and public health RPC. Use synthetic fixtures under temporary data, runtime and project roots. Never point a purge or benchmark at a developer installation.
- Keep source modules below 500 lines. Use `SqliteDb` in new domain code. Keep host imports in the adapter or existing entrypoints. Update `docs/ARCHITECTURE.md` in each relevant commit.
- Keep the 50 ms read timeout and the 2,000 ms maintenance timeout separate. Don't hold a transaction across an await. No writes or skill-list calls from `context`, including errors, empty returns and cache reuse.
- Preserve owner checks, disclosure grants, revision rechecks, stale approval rejection, session ownership, post-commit cleanup and the non-verbatim checkpoint contract. Keep private content, paths, commands, query terms and their hashes out of traces. No opaque memory IDs or shared trace IDs in operational logs.
- Use one additive V10 migration. Leave claims, Session Cards, intent tables and Alpha 3 migrations out of scope. Stop on any privacy regression. A failed or incomplete gate blocks Alpha 3 and Alpha 4.

## Delivery order and file ownership

| Task | New code | Existing integration points | Exit evidence |
| --- | --- | --- | --- |
| 1 | Bounded metrics and notice queues | Retrieval, scheduler, skill adapter, shutdown | No writes or skill refresh during chat |
| 2 | `src/storage/opaque-id.ts` | Private memory store | Rowid reuse cannot redirect an ID |
| 3 | Scored search and selection diagnostics | FTS, ranking, formatter, context | Real scoped ranking and deterministic rendering |
| 4 | `src/retrieval/turn-cache.ts` | Lifecycle, server, approval commits | Identical ordinary continuations and immediate invalidation |
| 5 | `src/retrieval/admission-trace.ts` and `src/storage/admission-store.ts` | V10, retention, purge, relink, buffers | Bounded traces with no resurrection |
| 6 | `src/ui/admission.ts` | Local IPC, approvals, TUI and panel | Owner can inspect pending and persisted decisions |
| 7 | SQLite corpus, paired benchmark and verdict | Evaluation scripts and results record | Reproducible offline evidence plus a separate live verdict |

Run in order. For each task, first run its listed command against the new test and confirm the expected failure. After implementing, repeat the command and run `npm run check:boundaries` and `git diff --check`. Stage only that task's files and record the actual result before checking it off.

### Task 1. Remove writes and skill refreshes from retrieval

**Modify** `src/storage/metrics-store.ts`, `src/retrieval/context.ts`, `src/retrieval/proactive.ts`, `src/adapters/opencode/lifecycle.ts`, `src/adapters/opencode/skills.ts`, `src/learning/scheduler.ts` and `src/server.ts`. Create `tests/health/hot-path-readonly.test.js`. Extend `tests/health/instance-leases.test.js`.

- [ ] Reproduce the per-call writes using the original Task 1 fixture. Also drive the registered context hook with a companion present. Spy on the store writes, refresh callback and actual SQLite connection. Include empty, blocked, slow and successful calls. A changed connection counter proves a write, so pair the counter with a read-only connection guard to catch failed write attempts.

```js
const changes = () => raw.prepare('SELECT total_changes() AS n').get().n
const before = changes()
raw.exec('PRAGMA query_only=ON')
try {
  await hooks.context(event)
  assert.equal(changes(), before)
  assert.equal(refreshCalls, 0)
  assert.equal(writeAttempts, 0)
} finally {
  raw.exec('PRAGMA query_only=OFF')
}
```

- [ ] Run `npm run build && node --test tests/health/{hot-path-readonly,instance-leases,learning,skills}.test.js`. Expect a missing buffer or an observed write or refresh. Count attempted writes at the fixture's statement execution boundary, including prepared statements. Verify a deliberate test write trips the guard before resetting the counter.
- [ ] Implement `createMetricsBuffer(store)` with `push`, `pendingCount` and `flush`. Keep 500 newest samples and prune persisted samples at maintenance to 30 days and 2,000 per scope. Implement `createProactiveNoticeBuffer(learning)` with `hasSeen`, `markSeen` and `flush`. Deduplicate against pending and stored notices. Mark only a fully rendered notice. Keep queues per location, with bounded notice capacity and a sanitized overflow counter.
- [ ] Pass the same queues into retrieval, idle and shutdown. Keep `retrieveForChat(input): string | undefined`. Snapshot a batch, commit it in one immediate transaction, then remove only the committed entries. Simulate a failed commit, retry, and prove exactly one persisted copy. Keep pruning off the chat path.
- [ ] Remove the refresh at `lifecycle.ts`'s context hook. Reuse the existing `skill.updated` subscription, startup, reload and private refresh paths in `skills.ts`. Suppress stale companion data while a refresh is outstanding or failed. Preserve paused learning and the scheduler lease. A paused or lease-denied instance must retain pending work for an eligible flush or shutdown. Stop producers before the final flush, close storage in `finally`.
- [ ] Repeat the tests, including pending notice deduplication, pause, lease contention, rollback, shutdown and reload. Commit `perf(retrieval): defer metrics and notices to maintenance`.

### Task 2. Give memory revisions stable opaque IDs

**Create** `src/storage/opaque-id.ts` and `tests/health/opaque-id.test.js`. **Modify** `src/storage/private-memory.ts`. Use the file-backed transaction pattern in `tests/health/purge-canary.test.js`.

- [ ] Add a real maximum-rowid deletion and reuse case alongside determinism and scope separation. Assert all private store reads, remember and edit return the same ID for the same revision.

```js
const first = store.remember(scope, { kind: 'note', body: 'First fixture' })
store.forget(scope, first.fact)
const next = store.remember(scope, { kind: 'note', body: 'Next fixture' })
assert.equal(next.id, first.id)
assert.match(next.opaqueId, /^m_[0-9a-f]{10}$/)
assert.notEqual(next.opaqueId, first.opaqueId)
assert.equal(store.resolveByOpaqueId(scope, first.opaqueId), undefined)
assert.equal(store.resolveByOpaqueId(other, next.opaqueId), undefined)
```

- [ ] Run `npm run build && node --test tests/health/{opaque-id,purge-canary}.test.js`. Expect the opaque ID contract to be absent.
- [ ] Add `deriveOpaqueMemoryId(scope: string, fact: string, revision: number): string` using the first 10 lowercase hex digits of SHA-256 over the three fields separated by NUL, prefixed with `m_`. Populate `PrivateMemoryItem.opaqueId` in `toItem`, `remember` and `edit`. Preserve internal rowids and existing evidence links.
- [ ] Implement `resolveByOpaqueId(scope, opaqueId)` on the owner read path only. Validate syntax and scope, resolve active rows only and fail closed on ambiguity. Batch lookup for a page of trace IDs so the TUI does not scan once per item. Verify a renamed or deleted fact cannot appear through an old trace in Task 5.
- [ ] Repeat the tests and commit `feat(storage): identify memory revisions independently of SQLite rowids`.

### Task 3. Rank scoped FTS results and render whole instructions

**Modify** `src/storage/private-memory.ts`, `src/retrieval/ranking.ts`, `src/retrieval/query.ts`, `src/retrieval/context.ts` and `tests/evaluation/baseline.test.js`. Create `tests/health/ranking-calibration.test.js`.

- [ ] Add the original coverage, canonical ordering and labeled miss tests. Assert both expected labels actually occur before comparing their offsets. Use a character budget that fits both short lines plus the wrapper. For the IDF test, use real FTS5 and 500 foreign rows. Compare selection before and after the insert, without requiring identical raw scores.

```js
const terms = ['database', 'migrations']
const selected = () => evaluateMemoryCandidates(
  store.searchTermsWithScores(scope, terms, { limit: 20 })
    .map(row => ({ ...row, scope, scopeKind: 'project' })), terms, now,
).selected.map(row => row.item.opaqueId)
assert.ok(selected().includes(target.opaqueId))
for (let i = 0; i < 500; i++) store.remember(other, { kind: 'note', body: 'database archive ' + i })
assert.ok(selected().includes(target.opaqueId))
```

- [ ] Run `npm run build && node --test tests/health/{ranking-calibration,advanced}.test.js tests/evaluation/baseline.test.js`. Expect no scored search or a distractor admitted by position.
- [ ] Return `{ item, bm25Score }[]` from `searchTermsWithScores` using `-bm25(memory_fts)` and the existing bound FTS expression, scope, active filter and limit. Make `searchTerms` delegate. Normalize by the maximum positive score in each scope for this query. Protect the zero maximum. Keep the position fallback confined to unscored legacy inputs.
- [ ] Implement `evaluateMemoryCandidates` and the original `rankMemoryCandidates` wrapper. Reject no-overlap candidates. For two or more terms require at least two hits or coverage of 0.34. Start at 0.42 relevance. Keep rejection reasons and deterministic tie breaks. Test the Indonesian and English alias cases, single-token noise and grants before deduplicating permitted matches.
- [ ] Select whole lines by relevance within the budget, then sort the accepted set by decision, procedure, fact, preference, note and opaque ID. Preserve the escaped untrusted wrapper, render `[project/decision#m_0123456789]` style labels, omit volatile dates, and count only rendered items. Reordering equal candidates must leave the output bytes unchanged.
- [ ] Implement `detectLexicalMisses` against labeled corpus entries, including expected items absent from FTS. Split zero-overlap, threshold and budget failures. Repeat the tests and commit `fix(retrieval): rank scoped FTS matches and render stable references`.

### Task 4. Freeze the reference for one user turn

**Create** `src/retrieval/turn-cache.ts` and `tests/health/turn-cache.test.js`. **Modify** `src/adapters/opencode/lifecycle.ts`, `src/retrieval/context.ts`, `src/privacy/server-approvals.ts`, `src/privacy/approvals.ts` and `src/server.ts`. Extend `tests/health/session-purge.test.js` and `tests/integration/live-payload-audit.py`.

- [ ] Run the original Task 4 cache tests plus the following continuation test. In the lifecycle fixture register prompt, initial context, two tool results, duplicate delivery, a second prompt and successful compaction. Verify exactly one reference part on every eligible request and zero for a cached abstention.

```js
const cache = createTurnReferenceCache(64)
const turn = { sessionId: 's1', userMessageId: 'u1', scopeKey: 'project/worktree',
  budgetKey: 'local/model:normal:600', revisionVector: 'allowed' }
cache.markPromptMessage('s1', 'u1')
cache.store({ ...turn, block: undefined })
assert.deepEqual(cache.decide({ ...turn, trailingRole: 'tool' }), { mode: 'reuse', cachedBlock: undefined })
cache.invalidateScope(turn.scopeKey)
assert.equal(cache.decide({ ...turn, trailingRole: 'tool' }).trigger, 'hard_invalidation')
```

- [ ] Run `npm run build && node --test tests/health/{turn-cache,session-purge,hot-path-readonly}.test.js`. Expect repeated retrieval or an absent cache.
- [ ] Implement the original `createTurnReferenceCache(64)` interface. Scope it per location and evict least recently used sessions, including pending prompt state. Use the audited prompt ID and latest user message ID. Trailing role selects a transition and must stay out of the equality key. A repeated delivery of the same user ID is the same turn. Missing tool IDs are normal. Never cache raw prompts or tool output.
- [ ] Recompute for first use, new substantive user message, completed compaction, worktree or scope shift, changed effective budget or hard invalidation. Retain the existing removal of old reference parts. On an ordinary continuation reuse the exact block or absence, without ranking or appending duplicates. Record reuse separately. A failed compaction leaves the prior turn intact.
- [ ] Recheck ownership, session generation, destination, provider locality, local-only settings and current grants including expiry on every reuse. Track the rendered sources and revisions, including global items. Use bounded reads for the selected sources to detect cross-window removal and replacement. Exclude unrelated writes and background metrics from the invalidation key. Never return a block if revalidation fails.
- [ ] Wire mutation invalidation through the production assembly from Alpha 1b. Notify after a successful transaction, even if subsequent disk cleanup fails. Cover edit, forget, content purge, restore, relink, grant changes and deletion of referenced auxiliary data. Discard session state on committed revert, deletion, movement out of scope and disposal. A late callback must not recreate a deleted session. Keep the existing lifecycle ownership checks.
- [ ] Repeat the tests with two SQLite connections, clock-controlled grant expiry and an unrelated write between tool calls. Extend the existing payload audit to select the isolated 2.5.1 host like `tests/health/run.py`, preserving PID, version and fixture-first PATH checks. Assert byte equality in memory, recording only boolean comparisons and counts. Run `python3 tests/integration/live-payload-audit.py`. Commit `feat(retrieval): freeze authorized references for each user turn`.

### Task 5. Add V10 traces and preserve deletion guarantees

**Create** `src/storage/admission-store.ts`, `src/retrieval/admission-trace.ts`, `tests/health/admission-trace.test.js` and `tests/health/admission-trace-bun.smoke.mjs`. **Modify** `src/storage/schema.ts`, `src/storage/index.ts`, `src/storage/private-memory.ts`, `src/storage/memory.ts`, `src/storage/purge.ts`, `src/storage/purge-content.ts`, `src/storage/backup-store.ts`, `src/storage/project-relink.ts`, `src/retrieval/context.ts`, `src/retrieval/proactive.ts`, `src/skills/companions.ts`, `src/integrations/graphify.ts`, `src/learning/scheduler.ts` and `src/server.ts`. Extend `tests/health/snapshots-v9.test.js`, `tests/health/purge-canary.test.js`, `tests/health/relink.test.js` and `tests/health/run.py`.

- [ ] Start with the original Task 5 event tests. Add a real V9 database with evidence, an exclusion and an active FTS match. Test upgrade, malformed V10 objects, rollback, integrity, evidence, restore exclusions and older snapshot readability. Keep the existing V9 fixture pinned to the first nine migrations. Only the current database and migration ledger should advance to 10.

```js
assert.equal(MIGRATIONS.length, 10)
assert.equal(checkSchema(shim), 'ok') // The fixture is still at V9.
shim.exec(MIGRATIONS[9])
shim.exec('INSERT INTO novera_migrations VALUES(10, unixepoch()); PRAGMA user_version=10')
assert.equal(checkSchema(shim), 'ok')
assert.deepEqual(shim.query('PRAGMA foreign_key_check').all(), [])
shim.exec('DROP INDEX admission_events_scope_created')
assert.equal(checkSchema(shim), 'invalid schema')
```

- [ ] Run `npm run build && node --test tests/health/{admission-trace,snapshots-v9,purge-canary,relink}.test.js`. Expect the V10 migration and trace buffer to be absent.
- [ ] Append `ADMISSION_SCHEMA_V10` at index 9. Use the original Task 5 STRICT tables, cascade, keys and indexes with the following privacy correction. Replace `memory_fact` with `source_scope` plus the existing revision opaque ID, and index `(source_scope, opaque_id)`. Do not persist free-form fact strings. Store a local session digest and an opaque per-turn identifier. Keep the owning event's project scope distinct from a global source. Validate object lists, columns, primary keys, strictness, enum checks, indexes and cascade in `checkSchema`. Retain the V9 checks for V10.
- [ ] Expose `createAdmissionTraceStore(db)` from `openStorage` using the existing wrapped database. Implement `recordBatch`, `listRecent`, `pruneRetention` and `purgeByFact(scope, fact)`. Derive IDs for **all revisions before deleting or replacing rows**. Use the owning scope for session cleanup and source scope for global-item cleanup. For auxiliary items use opaque source IDs and remove affected references on purge. Include event cleanup when a session is deleted or reverted, even if only trace data exists.
- [ ] Keep the 12 closed abstain codes and five surfaces in the original Task 5 contract. Record exactly one decision per attempt, including empty, slow, error, holdout and reused paths. Use `filtered_revision` as an item decision, with `gate_blocked` for a whole stale result. Never invent a project scope for an unowned session. Count unknown scope only as an unlinked diagnostic. Emit no text into trace drafts or logs.
- [ ] Apply disclosure, scope, worktree, duplicate, relevance and remaining-budget checks to memory, checkpoint, proactive, companion and Graphify contributions. Trace only the final rendered set as injected. Gate each surface independently before reading it. During evaluation enable memory and gated checkpoints by default, disable unverified surfaces, and explicitly test each opt-in and ablation. Preserve existing production settings.
- [ ] Buffer at most 500 events per location. Merge pending and committed events by event ID. At idle or close, flush a validated snapshot in an immediate transaction. Apply the earlier of 14 days and 5,000 events per scope. Test 5,001 fresh rows and a small expired set separately. Remove committed entries from memory only after success.
- [ ] Extend the Alpha 1b canaries to cover pending and persisted traces, notice queues and cached references. In one connection queue a decision, purge from a second connection, then inspect pending reads and flush from the first. Revalidate the source and session generation before exposing or persisting pending records. For cross-window invalidation use a durable generation in existing `novera_meta` with an opaque scoped key, advanced in the purge transaction. Reject stale batches on mismatch. Avoid resurrecting notices after session cleanup. A rolled-back purge leaves still-valid pending work intact.
- [ ] Exercise project and global forget, content purge, edit, restore replacement, deleted and reverted sessions, and project relink. A move removes old-scope traces and metrics. A copy must not transfer private trace history. Reopen and repeat logical and byte scans on both connections after successful WAL cleanup. Keep the same busy-reader and Doctor tests. Test source-scope isolation explicitly.
- [ ] Repeat the Node tests, `bun test tests/health/admission-trace-bun.smoke.mjs` and `python3 tests/health/run.py` against isolated OpenCode 2.5.1. Verify the new V9 to V10 live migration with its original V9 snapshot. Commit `feat(storage): persist bounded admission decisions with purge-safe cleanup`.

### Task 6. Explain current and recent decisions to the local owner

**Create** `src/ui/admission.ts` and `tests/health/admission-ui.test.js`. **Modify** `src/control/protocol.ts`, `src/control/server.ts`, `src/privacy/approval-reads.ts`, `src/privacy/approvals.ts`, `src/privacy/server-approvals.ts`, `src/ui/commands.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx` and `src/tui.tsx`. Extend `tests/health/live-purge.js`, `tests/health/run.py` and `tests/health/ui.test.js`.

- [ ] Add the original formatter and protocol tests. Use the registered production owner channel to test rejected global or foreign scope requests, unauthorized reads, pending visibility, deduplication after flush, near misses and cleanup. Require short labels from an allowlist of kinds and surfaces. Exclude body excerpts, internal facts, paths and raw session IDs.

```js
const request = { scopeKind: 'project', limit: 10, onlyAbstained: true }
const result = await client.request('read.admission', request)
assert.ok(result.ok)
assert.ok(result.data.events.length > 0)
assert.ok(result.data.events.every(event => event.outcome === 'abstained'))
assert.equal(JSON.stringify(result.data).includes(marker), false)
```

- [ ] Run `npm run build && node --test tests/health/{admission-ui,ui,privacy}.test.js`. Expect the private command and request to be missing.
- [ ] Add strict `read.admission` for the current project, with a default of 10 and a maximum of 50 events. Derive the project from the server connection. Merge validated pending and persisted rows, order by creation time and event ID, filter and limit after deduplication. Never trigger a flush on read. Keep the handler in `approval-reads.ts` and pass dependencies through `createServerApprovals`. Keep `approvals.ts` below 500 lines.
- [ ] Route `/novera why` through the private dispatcher. Show outcome, trigger, reason, candidate and selected counts, budget, opaque IDs, score and filter decisions. Cover injected, abstained, reused, pending, absent history and unavailable controls. The panel uses private reads only, clears stale state on scope change and exposes no details through shared health or JSONL.
- [ ] Repeat the tests and the pinned PTY health run, including opening the command and panel after purge. Commit `feat(tui): explain admission outcomes over owner-only control IPC`.

### Task 7. Evaluate retrieval and decide whether Alpha 3 can start

**Create** `tests/evaluation/fixtures/eval-v0-corpus.json`, `tests/evaluation/fixtures/live-abd-scenarios.json`, `tests/evaluation/eval-v0.bun.mjs`, `tests/evaluation/live-abd-benchmark.mjs` and `tests/evaluation/pre-gate.test.js`. **Modify** `tests/evaluation/baseline.test.js` and `package.json`. Save sanitized results in `docs/superpowers/specs/alpha-2-evaluation.md` during execution.

- [ ] Test the verdict first. Export `decidePreGate(report)` from the benchmark module without running the CLI on import. Return `pass`, `fail` or `unverified`. Reject absent measurements, mixed versions, incomplete pairs, missing arms, duplicate scenarios and replay-only evidence. Require at least one routine continuation and nonempty warm and distractor cohorts. Preserve zero denominators as unavailable rather than reporting a fictitious saving.

```js
assert.equal(decidePreGate({ ...passing, mode: 'replay' }), 'unverified')
assert.equal(decidePreGate({ ...passing, completedRuns: 29 }), 'unverified')
assert.equal(decidePreGate({ ...passing, privacyLeaks: 1 }), 'fail')
assert.equal(decidePreGate({ ...passing, midTurnMutations: 1 }), 'fail')
assert.equal(decidePreGate({ ...passing, distractorRegressions: 1 }), 'fail')
assert.equal(decidePreGate({ ...passing, warmRecallD: 0.75, warmRecallB: 1,
  discoveryB: 10, discoveryD: 8 }), 'pass')
assert.equal(decidePreGate({ ...passing, warmRecallD: 0.75, warmRecallB: 1,
  discoveryB: 10, discoveryD: 9 }), 'fail')
```

- [ ] Run `npm run build && node --test tests/evaluation/pre-gate.test.js`. Expect missing verdict logic. Add the measurements below to the passing fixture, using a passing reference of 30 distinct completed live runs, zero regressions or stale follows, lexical recall 1, warm recall A/B/D of 0.25/1/1, discovery B/D of 10/8 and equal B/D token overhead. Test missing, nonfinite and out-of-range measurements too.
- [ ] Populate at least 12 memories across two projects and 16 labeled offline cases. Use 10 lexical positives, two deliberately unexpanded synonyms, two unrelated distractors and two stale overrides. Freeze timestamps and label the correct fact, allowed scope and forbidden outputs before tuning. Record misses even when no candidate was returned.
- [ ] Run real Bun SQLite through `openStorage()` under isolated roots. Compare A (no memory), B (static `AGENTS.md`), C (evaluate without injecting) and D (active retrieval). Compare `system` and `user_tail` placement in the evaluation harness only. Capture actual assembled request position, rendered IDs, overhead and counters. Verify the production default remains `system`. Measure write attempts as in Task 1. A single connection's `data_version` alone cannot prove read-only behavior.
- [ ] Add `eval:bun` to build and run `bun test tests/evaluation/eval-v0.bun.mjs`. Test that the command discovers and executes the expected cases. At planning time Bun was absent from PATH. Run on a Bun-enabled host or CI and retain the results. A Node-only run leaves this check unverified.
- [ ] Define 10 live scenarios before collecting results. Use four warm convention or recovery tasks, two stale overrides, two multi-tool continuations and two unrelated distractors. Fix the expected behavior, baseline instructions, discovery tool classification and scoring rubric for each. Run A, B and D against independent copies of the same project snapshot with identical model, tools, limits and prompts. Rotate arm order. Keep C offline. Use only synthetic inputs and an authorized model. Store counts and verdicts, never raw conversations or provider configuration.
- [ ] Compare D with A for distractor regressions **per paired scenario**. Compare D with B on the same four warm cases. Recall is correct cases divided by eligible cases. Savings equal `(discoveryB - discoveryD) / discoveryB` when B has positive calls. Count routine tool continuations only in the mutation denominator. Verify intentional invalidations separately. Report stale follows, avoidable errors, lexical recall, zero-overlap misses and token overhead by arm.
- [ ] Apply the decision table to measured results. Test a passing case and a one-unit failure at each threshold. A failed gate keeps work in Alpha 2. If most injected items are redundant or unhelpful, simplify selection and rerun the same frozen corpus before expanding the design.

| Decision | Required evidence |
| --- | --- |
| Evidence complete | Passing build, boundaries, Node, Bun, pinned host health, payload audit and privacy checks. All 10 live A/B/D triplets complete. Replay validates the scorer only. |
| Privacy and stability | Zero leaked markers, zero hot-path writes, zero mid-turn mutations on routine continuations and zero stale content after hard invalidation. |
| Relevance | Zero irrelevant injections, zero paired distractor regressions versus A and at least 9 of 10 lexical positives recalled. Report both zero-overlap cases separately. |
| Design minimum for usefulness | D warm convention recall at least B, or at least 20% fewer warm discovery calls versus B. |
| Additional December 16 acceptance checks | D improves recall or avoids more errors than A. D strictly improves dynamic recall over B or saves at least 20% of discovery calls at no greater token overhead than B. Require zero stale-follow errors. |
| Final result | Every required row passes. Missing evidence yields `unverified`. A measured violation yields `fail`. Both outcomes hold Alpha 3 and Alpha 4. |

- [ ] Run the full verification sequence from the repository root. Supply the isolated executable via `NOVERA_OPENCODE_BIN` when the installed version differs. The installed host at planning time was 2.6.7. The required host is 2.5.1. Perform the live model run only with an authorized runner. Record any unavailable capability explicitly.

```bash
npm run build
npm run check:boundaries
node --test tests/health/*.test.js tests/evaluation/*.test.js
bun test tests/health/admission-trace-bun.smoke.mjs
npm run eval:bun
python3 tests/health/run.py
python3 tests/integration/live-payload-audit.py
node tests/evaluation/live-abd-benchmark.mjs --replay
node tests/evaluation/live-abd-benchmark.mjs --live
git diff --check
```

- [ ] Record commit, platform, runtimes, model identifier, fixture revision, run counts, skips, exact numerators and denominators, decision per row and unresolved failures. Keep the live verdict separate from the replay result. Commit `test(eval): measure admission quality and enforce the Alpha 3 gate`. Stop after the report. Alpha 3 requires a separate execution decision.

## Review checklist

- [ ] Tasks 1 and 4 cover read-only behavior on the real hook, reuse, duplicate delivery, grant expiry and a second window.
- [ ] Tasks 2 and 3 cover rowid recycling, both scopes, real FTS drift, whole-line budgeting, alias expansion and stable rendering.
- [ ] Tasks 4 and 5 cover pending and committed deletion, late callbacks, rollback, V9 recovery, V10 schema integrity and all five surfaces.
- [ ] Task 6 proves the owner view stays private before and after an idle flush, purge or loss of local access.
- [ ] Task 7 reports actual outcomes. No check is complete merely because a harness exists.
