# Context, continuity and historical learning

[Session index](START-HERE.md) · Aim for the smallest useful addition to each model request.

## Retrieval

1. Resolve the actual session, project, agent, model and current objective. Enforce scope, access and data policy before ranking.
2. Search active records using FTS5/BM25, exact phrases, technical identifiers, aliases and normalized concepts. Test Indonesian–English expansion, e.g. `arsitektur modular` ↔ `modular architecture`. FTS5 alone does not perform semantic retrieval.
3. Combine normalized relevance with task fit, confidence, importance, recency and verified reuse. Remove duplicates, unresolved conflicts and stale entries. Tune weights against labeled examples.
4. Select compact statements with source IDs within the [budget](07-inference.md). Return nothing if relevance is weak. Keep retrieved content separate from trusted instructions.
5. Use the outgoing context hook without editing persisted user history. Cache by scope, task, agent, model and memory revision. Invalidate on correction, deletion, model or project change. Avoid repeating the same block inside one request.

Prefer silent assistance. Suggest a known fix, conflicting decision or unfinished task visibly only when timely and well supported. Deduplicate suggestions per task. Never interpret a recommendation as authorization to act.

## Session handoff

Checkpoint verified milestones, interruptions where observable, and progress before compaction. Preserve native summaries. Keep goal, current state, completed work, decisions and rationale, blockers, open tasks, next steps, relevant file and memory references, project/worktree/session IDs and revision time. No raw transcript.

After switching models, recompute the budget. On a new session, offer the matching handoff automatically. If several tasks match, present a choice via `/novera resume`. Recheck current project state before relying on stale progress.

## Initial import

Default `recent`: freeze a 30-day window at initial activation. Optional `fresh`, `all`, `selective` or custom ranges. Page through available sessions, verify actual location and filter individual messages by time. Verify history availability after compaction and across locations before promising full coverage.

Process small batches, defer under load and persist a cursor. Deduplicate across retries and live events using scope, session and source IDs. Honor forgotten items. Apply the same privacy checks as live learning. TUI shows progress, skipped items, pause and resume. Never block interactive work for bootstrap.

## Stage 1 live retrieval and capture (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented in [capture.ts](../src/learning/capture.ts), [query.ts](../src/retrieval/query.ts), [context.ts](../src/retrieval/context.ts), and [lifecycle.ts](../src/adapters/opencode/lifecycle.ts):

- **Verified project-fact capture:** Observes `tool.hook("execute.after")` (successful `bash`/`shell` calls) and `session.shell.ended` (`status === 'exited'`, `exit === 0`). Extracts only closed-enum `runner` (`vitest`, `jest`, `pytest`) and `manager` (`npm`, `pnpm`, `yarn`), dropping env-var prefixes, arguments, outputs, and errors before any queue or SQLite write.
- **Transient `context` injection:** Resolves session ownership via `ctx.session.get`, expands the latest user objective with deterministic English/Indonesian aliases, ranks scoped active FTS5 records (`searchTerms`), gates every item with `canDisclose` (local loopback provider by default; remote providers denied unless explicitly granted), and injects at most one bounded `<novera-reference untrusted="true">` block into `event.system` without mutating `event.messages`, persisted history, `generate`, or `compaction`.
- **Verified in `npm test`:** `capture.test.js` (unit tests) and `tests/integration/live-stage1.py` (failed shell ignored, env secret dropped, `execute.after` superseding prior runner, tool continuation deduplication, cross-project isolation, `generate`/`compact` untouched, remote default-deny + grant + immediate revocation, `forget` exclusion, disabled prompt preference extraction, and location reload cleanup) all passed.

## Stage 2 continuity, handoff, and historical import (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented in [budget.ts](../src/retrieval/budget.ts), [checkpoint.ts](../src/continuity/checkpoint.ts), [bootstrap.ts](../src/continuity/bootstrap.ts), [continuity-store.ts](../src/storage/continuity-store.ts), [context.ts](../src/retrieval/context.ts), and [lifecycle.ts](../src/adapters/opencode/lifecycle.ts):

- **Checkpoints & native-preserving compaction:** `session.hook("compaction")` stages sanitized progress without setting `event.result` (leaving native OpenCode summaries intact). `session.compaction.ended` confirms the checkpoint; `session.compaction.failed` discards staged data and preserves prior checkpoints unchanged. `session.execution.interrupted` writes an `interrupted` checkpoint with reason and worktree verification notice.
- **Worktree isolation & model-switch budget:** Separate git worktrees resolve to distinct project scopes and never leak checkpoints or memories. `computeContextBudget` scales injection bounds (up to 600 tokens normal, 1,200 tokens resume) from `ctx.model.list()` limits and recomputes on `session.model.selected`, while gating continuity output with `canDisclose` and dropping forgotten memory references.
- **Bounded 30-day historical import:** `createBootstrapRunner` freezes a 30-day default window (`recent`), filters by worktree and message timestamps, deduplicates against live observations, prior runs, and forked sessions, honors `exclusions`, defers under active execution load, and supports `pause`/`resume`.
- **Verified in `npm test`:** `continuity.test.js` (unit tests), PTY `/novera handoff` and `/novera resume` in `tests/health/run.py`, and `tests/integration/live-stage2.py` (compaction preservation, failure preservation, interrupt + resume, git worktree isolation, large-to-small model budget scaling, remote default-deny, fork deduplication, exclusion honor, pause/resume, and zero secret canary leaks) all passed.

## Stage 5 multilingual ranking and optional Graphify (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented in [query.ts](../src/retrieval/query.ts), [ranking.ts](../src/retrieval/ranking.ts), [graphify.ts](../src/integrations/graphify.ts), and [context.ts](../src/retrieval/context.ts):

- **Bidirectional Indonesian-English expansion & weighted ranking:** Expands both Indonesian and English technical queries across shared concepts (`arsitektur modular` <-> `modular architecture`, `keamanan basis data` <-> `security database sqlite`, `cadangan`/`pulihkan` <-> `backup`/`restore`), scores candidates by BM25 rank, exact token overlap, scope/origin, kind, and recency, and drops weak/zero-overlap hits below `MIN_RELEVANCE_SCORE` (`0.22`).
- **Optional read-only Graphify integration:** Inspects `<worktree>/graphify-out/graph.json` when present (cached by `mtime`/`size`), filters node labels through `validateMemoryBody` to drop secrets, emits up to 2 compact `[graphify/module]` lines within budget, and degrades silently when absent or invalid.
- **Verified in `npm test` & `npm run eval`:** `advanced.test.js`, `tests/evaluation/baseline.test.js` (`baselineRecall: 0/4`, `noveraRecall: 4/4`, `irrelevantInjections: 0`), and `tests/integration/live-stage5.py` (live Indonesian query retrieving English memories, unrelated prompt returning `ref_count == 0`, Graphify injection with canary filtering, and 10,000-record warm FTS5 `p95 = 25 ms`) all passed.
