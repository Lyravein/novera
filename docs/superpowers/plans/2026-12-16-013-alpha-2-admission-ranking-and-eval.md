# Novera 0.1.3-alpha.2 Implementation Plan: Admission Control, Ranking, and Evaluation v0

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate hot-path SQLite writes, fix FTS5 BM25 ranking and distractor thresholds, freeze `<novera-reference>` per user turn via `prompt` hook `messageID` and trailing role, add buffered SQLite admission tracing with TUI why-injected/why-empty views, and pass a Bun-backed SQLite Eval v0 plus 10-scenario paired live A/B/D pre-gate before `0.1.3-alpha.3`.

**Architecture:** Online retrieval in `createContextRetriever()` (`src/retrieval/context.ts`) becomes strictly read-only on SQLite: metric samples, proactive notice dedupes, and admission trace records buffer in memory and flush inside idle/shutdown maintenance (`src/learning/scheduler.ts`). Retrieval triggers are gated per user turn (`src/retrieval/turn-cache.ts`) using `prompt` hook `messageID`, trailing message role, scope/policy revisions, and budget keys; FTS5 `bm25(memory_fts)` scores are normalized within the query candidate set with an explicit multi-term coverage floor, canonical render order, and stable opaque IDs derived from `(scope, fact, revision)`.

**Tech Stack:** TypeScript ESM (`NodeNext`), SQLite + FTS5 + WAL (`bun:sqlite`), `@opencode/plugin@2.5.1`, Zod `4.6.7`, OpenTUI + SolidJS (`src/ui/`), `node:test` (`npm test`), Bun (`bun test` / `bun` for SQLite-backed evals).

**Spec:** `docs/superpowers/specs/2026-12-16-novera-0-1x-design.md` (with mandatory fixes from board #3 and prerequisites `0.1.3-alpha.1a` / `0.1.3-alpha.1b` landed).

## Global Constraints

- Prerequisites before starting `alpha.2`: `0.1.3-alpha.1a` (live OpenCode V2 payload audit of `prompt` `messageID`, trailing message role, `SystemPart` shape, JSONL ops logger, zero silent `catch {}`) and `0.1.3-alpha.1b` (purge canary gate passing with zero leaked bytes) must be complete.
- Hot-path read rule: `retrieveForChat()` and the OpenCode `context` hook must execute zero synchronous SQLite `INSERT`/`UPDATE`/`DELETE` statements and zero `ctx.skill.list` RPC roundtrips when companion state is clean.
- Long `busy_timeout=2000` (via `runWithMaintenanceTimeout` from `alpha.1a`) is reserved for maintenance/idle flush paths; hot-path reads use the default short timeout instead of stalling the OpenCode event loop.
- Stable opaque IDs: never expose or reference mutable `memories.id` rowids (which SQLite reuses on max-row delete without `AUTOINCREMENT`); derive opaque IDs deterministically from `(scope, fact, revision)`.
- Privacy boundary: never store raw prompts, memory bodies, file paths, secrets, or low-entropy query tokens in `admission_events` or JSONL ops logs, and never emit memory IDs or a shared trace-correlation ID into the JSONL ops log.
- Auxiliary surfaces (`checkpoint`, `proactive`, `companion`, `graphify`) must pass unified surface gates and be traced in `admission_items`; un-gated surfaces default off during `0.1.x` evaluation.
- Core domain decoupling (`0.2` readiness): new modules under `src/retrieval/` must code against `SqliteDb` (`src/storage/db.ts`) and pass `scripts/check-boundaries.mjs` (no `@opencode/*` or `bun:sqlite` imports).
- Migration sequence builds on `alpha.1a` (`V8`) and `alpha.1b` (`V9`): `alpha.2` adds `V10` (`MIGRATIONS` index 9) and updates `checkSchema()` and `project-relink.ts` in lockstep.
- Update `docs/ARCHITECTURE.md` with one line per added or modified module.

## Review Focus

- Single-token distractor vs multi-term query: a 4-term query where one candidate matches only 1 common token at position 0 must be rejected by the coverage floor instead of clearing `MIN_RELEVANCE_SCORE`.
- Cross-scope IDF drift in shared `memory_fts`: adding 500 unrelated memories in a second project scope must not cause a relevant 2-term match in the active project scope to fall below threshold.
- Rowid reuse after `forget` of the highest `memories.id`: creating a new memory that receives the recycled SQLite `id` must produce a distinct `opaqueId`, and prior `admission_items` must never resolve to the new memory.
- Tool-continuation cache stability vs hard invalidation: after `forget`, `edit`, or `grant.revoke`, the very next `context` hook call in the same user turn must invalidate and recompute the frozen block instead of serving stale cached text.
- Zero-overlap lexical miss detection: labeled Eval v0 scenarios whose query uses synonyms absent from `ALIAS_MAP` must be surfaced as `zeroOverlapMisses` rather than silently reporting `no_candidates` with 100% precision.

---

## File Structure

- Create: `src/storage/opaque-id.ts`: pure SHA-256 `(scope, fact, revision)` opaque ID formatter (`m_<10hex>`).
- Create: `src/retrieval/turn-cache.ts`: decoupled per-session frozen block cache keyed by `(userMessageId, trailingRole, revisionVector, worktree, budgetKey)`.
- Create: `src/retrieval/admission-trace.ts`: closed abstain reason codes, surface gate types, in-memory trace ring buffer, and SQLite flush/query store.
- Create: `src/ui/admission.ts`: TUI command handler for `/novera why` (why-injected / why-empty / near-miss inspection over Control IPC).
- Create: `tests/evaluation/fixtures/eval-v0-corpus.json`: deterministic SQLite/FTS5 fixtures (conventions, staleness, distractors, zero-overlap lexical misses).
- Create: `tests/evaluation/fixtures/live-abd-scenarios.json`: 10-scenario paired live benchmark definitions for Arms A, B, and D.
- Create: `tests/evaluation/eval-v0.bun.mjs`: Bun-backed SQLite deterministic Eval v0 runner (Arms A/B/C/D + `system` vs `user_tail` ablation + labeled miss rate).
- Create: `tests/evaluation/live-abd-benchmark.mjs`: paired live A/B/D benchmark harness and pre-gate evaluator.
- Modify: `src/storage/schema.ts`: add `ADMISSION_SCHEMA_V10` (`admission_events`, `admission_items`, indexes) and `V10_SCHEMA_OBJECTS`.
- Modify: `src/storage/index.ts`: wire `V10_SCHEMA_OBJECTS` in `checkSchema()` and expose `admission` store on `openStorage()`.
- Modify: `src/storage/private-memory.ts`: expose `opaqueId` on `PrivateMemoryItem`, `resolveByOpaqueId()`, and `searchTermsWithScores()` returning real `-bm25(memory_fts)`.
- Modify: `src/storage/metrics-store.ts`: remove hot-path `DELETE`/`SELECT count(*)` pruning from `recordRetrievalSample()`, add `MetricsBuffer` for idle flush + `pruneMetrics()`.
- Modify: `src/storage/project-relink.ts`: explicitly clean `admission_events`, `admission_items`, and `retrieval_metrics` on `mode === 'move'`.
- Modify: `src/retrieval/ranking.ts`: normalized relative BM25 scoring, multi-term coverage floor, calibrated `MIN_RELEVANCE_SCORE`, and per-candidate filter reason codes.
- Modify: `src/retrieval/query.ts`: canonical render sort (kind rank + `opaqueId`), no volatile timestamps, no mid-instruction truncation, `[scopeKind/kind#opaqueId]` format.
- Modify: `src/retrieval/proactive.ts` and `src/skills/companions.ts` and `src/integrations/graphify.ts`: return structured scored/gated candidate diagnostics for unified trace.
- Modify: `src/retrieval/context.ts`: read-only hot path, buffered trace/metrics/proactive notices, closed abstain codes, unified surface gates.
- Modify: `src/adapters/opencode/skills.ts` and `src/adapters/opencode/lifecycle.ts`: eliminate `refreshManualSkills()` from `context` hook, subscribe to `prompt` hook for `messageID` + trailing role, wire `turnCache` + idle flush.
- Modify: `src/learning/scheduler.ts` and `src/server.ts`: flush buffered admission trace, metrics, and proactive notices at idle and shutdown, and run `pruneMetrics()` + `pruneAdmissionTrace()`.
- Modify: `src/control/protocol.ts`, `src/control/server.ts`, `src/privacy/approval-reads.ts`, `src/ui/commands.ts`, `src/ui/controls.ts`, `src/ui/panel.tsx`: add `read.admission`, `/novera why`, and panel status integration.
- Modify: `package.json`: add `"eval:bun": "npm run build && bun test tests/evaluation/eval-v0.bun.mjs"`.
- Modify: `docs/ARCHITECTURE.md`: update module index lines.

---

### Task 1: Eliminate Hot-Path DB Writes and `refreshManualSkills()` RPCs

**Files:**
- Modify: `src/storage/metrics-store.ts:71-189`
- Modify: `src/retrieval/context.ts:23-61,184-210,329-345`
- Modify: `src/adapters/opencode/skills.ts:74-151`
- Modify: `src/adapters/opencode/lifecycle.ts:170-202`
- Modify: `src/learning/scheduler.ts:57-87`
- Test: `tests/health/hot-path-readonly.test.js`

**Interfaces:**
- Consumes: `LearningStore.hasProactiveNotice`, `LearningStore.recordProactiveNotice`, `MetricsStore.summarizeRetrieval`
- Produces:
  - `createMetricsBuffer(store: Pick<MetricsStore, 'recordSamplesBatch' | 'pruneMetrics'>)` with `push(input: RetrievalSampleInput, nowMs?: number): void`, `flush(): number`, `pendingCount(): number`
  - `createProactiveNoticeBuffer(learning: Pick<LearningStore, 'hasProactiveNotice' | 'recordProactiveNotice'>)` with `hasSeen(scope: string, taskKey: string, noticeKey: string): boolean`, `markSeen(scope: string, taskKey: string, noticeKey: string, nowMs?: number): void`, `flush(runImmediate: <T>(fn: () => T) => T): number`
  - `MetricsStore.recordSamplesBatch(samples: ReadonlyArray<RetrievalSampleInput & { nowMs: number }>): number`
  - `MetricsStore.pruneMetrics(scope: string, nowMs?: number): number`

- [ ] **Step 1: Write the failing test**

Create `tests/health/hot-path-readonly.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createMetricsBuffer } from '../../dist/storage/metrics-store.js'

test('retrieveForChat performs zero SQLite writes and deduplicates proactive notices in memory until idle flush', () => {
  let dbWrites = 0
  const flushedMetrics = []
  const flushedNotices = []

  const metricsBuffer = createMetricsBuffer({
    recordSamplesBatch(samples) {
      dbWrites += samples.length
      flushedMetrics.push(...samples)
      return samples.length
    },
    pruneMetrics() {
      return 0
    },
  })

  const retriever = createContextRetriever({
    privateStore: {
      scopeRevision: () => '1:1:1:0',
      searchTerms: () => [],
      list: () => ({ items: [], total: 0 }),
    },
    grants: {
      policyRevision: () => 1,
      canDisclose: () => true,
    },
    learning: {
      learningRevision: () => '0:1:100:1:0:0',
      getSettings: () => ({ scope: '11111111-1111-4111-8111-111111111111', inferenceMode: 'offline', customModel: null, paused: false, localOnlyDisclosure: false, updatedAt: 0 }),
      listProcedures: () => [{
        id: 'p1', scope: '11111111-1111-4111-8111-111111111111', key: 'recovery:test-run:runner:pytest',
        category: 'test-run', title: 'Run pytest', guidance: 'Use pytest -q',
        triggerTerms: ['pytest', 'test'], applicability: 'project', status: 'active',
        confidence: 0.9, verifiedTasks: 3, reuseSuccesses: 2, reuseFailures: 0,
        lastVerifiedAt: 1000, createdAt: 1000, updatedAt: 1000,
      }],
      hasProactiveNotice: () => false,
      recordProactiveNotice: (...args) => {
        dbWrites++
        flushedNotices.push(args)
      },
    },
    metricsBuffer,
  })

  const block1 = retriever.retrieveForChat({
    projectScope: '11111111-1111-4111-8111-111111111111',
    sessionId: 'sess-1',
    queryText: 'run pytest',
    destination: 'local/model',
    isApprovedLocal: true,
    surfacePolicy: { proactive: true },
    nowMs: 1_750_000_000_000,
  })

  assert.ok(block1?.includes('Use pytest -q'))
  assert.equal(dbWrites, 0)
  assert.equal(metricsBuffer.pendingCount(), 1)

  const block2 = retriever.retrieveForChat({
    projectScope: '11111111-1111-4111-8111-111111111111',
    sessionId: 'sess-1',
    queryText: 'run pytest',
    destination: 'local/model',
    isApprovedLocal: true,
    surfacePolicy: { proactive: true },
    nowMs: 1_750_000_001_000,
  })

  assert.equal(block2, undefined)
  assert.equal(dbWrites, 0)

  retriever.flushBuffers((fn) => fn())
  metricsBuffer.flush()
  assert.equal(flushedMetrics.length, 2)
  assert.equal(flushedNotices.length, 1)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/hot-path-readonly.test.js`
Expected: FAIL because `createMetricsBuffer`, `metricsBuffer`, `surfacePolicy`, and `flushBuffers` do not exist yet.

- [ ] **Step 3: Implement buffered metrics, buffered proactive notices, and remove hot-path `refreshManualSkills()`**

1. In `src/storage/metrics-store.ts`:
   - Remove the `DELETE FROM retrieval_metrics` and `SELECT count(*)` pruning lines (`lines 104-116`) from `recordRetrievalSample()`.
   - Add `recordSamplesBatch(samples)` (single transaction insert) and `pruneMetrics(scope, nowMs = Date.now()): number` (30-day + `MAX_ROWS_PER_SCOPE = 2000` pruning).
   - Export `createMetricsBuffer(store)` holding up to 500 pending samples in memory (`push`, `flush`, `pendingCount`).
2. In `src/retrieval/proactive.ts`:
   - Allow `pickProactiveCandidate` to accept a `hasSeenNotice(scope, taskKey, noticeKey): boolean` callback so it checks the in-memory `ProactiveNoticeBuffer` plus DB `hasProactiveNotice`.
3. In `src/retrieval/context.ts`:
   - Replace direct `deps.learning?.recordProactiveNotice(...)` and `deps.metrics?.recordRetrievalSample(...)` calls in `retrieveForChat()` with in-memory pushes to `ProactiveNoticeBuffer` and `metricsBuffer` (if `metrics` is passed without `metricsBuffer`, wrap or buffer internally).
   - Expose `flushBuffers(runImmediate: <T>(fn: () => T) => T): { notices: number }` on the returned retriever.
4. In `src/adapters/opencode/skills.ts` and `src/adapters/opencode/lifecycle.ts:184-186`:
   - Remove `if (skills && refreshManualSkills && ...) await refreshManualSkills()` from the `context` hook (`lifecycle.ts:184-186`).
   - Track `manualSkillsDirty` in `skills.ts` (set on `skill.updated` event) and only refresh in `skill.updated`, `syncAndReload()`, or Control IPC `read.skills` / `preview`.
5. In `src/learning/scheduler.ts` (`runNow`) and `src/server.ts` (`shutdown`):
   - Call `flushPendingRetrievalBuffers()` and `metricsStore.pruneMetrics(scope, currentTs)` during idle/retention sweeps and before `storage.close()` on shutdown.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/hot-path-readonly.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/metrics-store.ts src/retrieval/proactive.ts src/retrieval/context.ts src/adapters/opencode/skills.ts src/adapters/opencode/lifecycle.ts src/learning/scheduler.ts src/server.ts tests/health/hot-path-readonly.test.js
git commit -m "perf(retrieval): eliminate hot-path SQLite writes and skill RPCs"
```

---

### Task 2: Stable Opaque Memory IDs Independent of SQLite Rowid Reuse

**Files:**
- Create: `src/storage/opaque-id.ts`
- Modify: `src/storage/private-memory.ts:8-44,123-173,207-229,251-263`
- Test: `tests/health/opaque-id.test.js`

**Interfaces:**
- Consumes: `node:crypto` (`createHash`)
- Produces:
  - `deriveOpaqueMemoryId(scope: string, fact: string, revision: number): string` returning `m_<10 lowercase hex chars>`
  - `PrivateMemoryItem.opaqueId: string`
  - `PrivateMemoryStore.resolveByOpaqueId(scope: string, opaqueId: string): PrivateMemoryItem | undefined`

- [ ] **Step 1: Write the failing test**

Create `tests/health/opaque-id.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveOpaqueMemoryId } from '../../dist/storage/opaque-id.js'

test('deriveOpaqueMemoryId is deterministic per (scope, fact, revision) and immune to rowid reuse', () => {
  const scope = '11111111-1111-4111-8111-111111111111'
  const idA = deriveOpaqueMemoryId(scope, 'mem:abc', 1)
  const idB = deriveOpaqueMemoryId(scope, 'mem:abc', 2)
  const idC = deriveOpaqueMemoryId(scope, 'mem:def', 1)

  assert.match(idA, /^m_[0-9a-f]{10}$/)
  assert.equal(idA, deriveOpaqueMemoryId(scope, 'mem:abc', 1))
  assert.notEqual(idA, idB)
  assert.notEqual(idA, idC)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/opaque-id.test.js`
Expected: FAIL with module not found (`dist/storage/opaque-id.js`).

- [ ] **Step 3: Implement `deriveOpaqueMemoryId()` and wire `opaqueId` + `resolveByOpaqueId()` into `PrivateMemoryStore`**

- In `src/storage/opaque-id.ts`: compute `sha256("${scope}\0${fact}\0${revision}")`, take `slice(0, 10)`, prefix `m_`.
- In `src/storage/private-memory.ts`:
  - Add `opaqueId: string` to `PrivateMemoryItem`, populated in `toItem()`, `remember()`, and `edit()` via `deriveOpaqueMemoryId(row.scope, row.fact, row.revision)`.
  - Add `resolveByOpaqueId(scope: string, opaqueId: string): PrivateMemoryItem | undefined` (validates `/^m_[0-9a-f]{10}$/`, scans active rows in `scope` and matches `deriveOpaqueMemoryId(row.scope, row.fact, row.revision) === opaqueId`; bounded per scope, zero `memories` table rebuild required, immune to SQLite `memories.id` reuse).
  - Add a Bun smoke assertion in `tests/health/storage-bun.smoke.mjs` (or new Bun test) verifying that forgetting the max-rowid memory and inserting a new memory reuses SQLite rowid `id` while producing a new `opaqueId` and failing lookup on the deleted `opaqueId`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/opaque-id.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/opaque-id.ts src/storage/private-memory.ts tests/health/opaque-id.test.js
git commit -m "feat(storage): add stable opaque memory IDs independent of rowid reuse"
```

---

### Task 3: Normalized FTS5 BM25 Ranking, Coverage Floor, Canonical Render Order, and Labeled Miss Detection

**Files:**
- Modify: `src/storage/private-memory.ts:207-229`
- Modify: `src/retrieval/ranking.ts:1-82`
- Modify: `src/retrieval/query.ts:129-176`
- Modify: `src/retrieval/context.ts:134-160,304-315`
- Test: `tests/health/ranking-calibration.test.js`

**Interfaces:**
- Consumes: `PrivateMemoryItem`, `deriveOpaqueMemoryId`
- Produces:
  - `PrivateMemoryStore.searchTermsWithScores(scope: string, terms: readonly string[], opts: { limit: number }): Array<{ item: PrivateMemoryItem; bm25Score: number }>`
  - `CandidateInput`: `{ scopeKind: 'project' | 'global'; scope: string; item: PrivateMemoryItem; bm25Score?: number; rankIndex?: number }`
  - `RankingEvaluationResult`: `{ selected: RankedCandidate[]; rejected: Array<{ candidate: CandidateInput; reason: 'filtered_coverage' | 'filtered_threshold' | 'filtered_duplicate'; score: number }> }`
  - `evaluateMemoryCandidates(candidates: ReadonlyArray<CandidateInput>, queryTerms: readonly string[], nowMs?: number): RankingEvaluationResult`
  - `rankMemoryCandidates(candidates, queryTerms, nowMs?)` (preserved wrapper returning `evaluateMemoryCandidates(...).selected`)
  - `detectLexicalMisses(corpus: ReadonlyArray<PrivateMemoryItem>, fixtures: ReadonlyArray<{ query: string; expectedFact: string }>): { total: number; zeroOverlapMisses: number; thresholdMisses: number; missRate: number; missedFacts: string[] }`

- [ ] **Step 1: Write the failing test**

Create `tests/health/ranking-calibration.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatReferenceBlock } from '../../dist/retrieval/query.js'
import {
  detectLexicalMisses,
  evaluateMemoryCandidates,
  MIN_RELEVANCE_SCORE,
  rankMemoryCandidates,
} from '../../dist/retrieval/ranking.js'

const SCOPE = '11111111-1111-4111-8111-111111111111'
const NOW = 1_750_000_000_000

function makeItem(id, fact, kind, body, updatedAt = NOW) {
  return {
    id,
    opaqueId: `m_${String(id).padStart(10, '0')}`,
    scope: SCOPE,
    fact,
    revision: 1,
    body,
    kind,
    origin: 'explicit-user',
    createdAt: updatedAt,
    updatedAt,
  }
}

test('normalized BM25 and coverage floor reject single-token distractors on multi-term queries', () => {
  const distractor = makeItem(1, 'mem:d1', 'note', 'Always keep database logs tidy')
  const relevant = makeItem(2, 'mem:r1', 'decision', 'Keep database migrations monotonic and filter secrets before SQLite writes')

  const result = evaluateMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: distractor, bm25Score: 1.2 },
      { scopeKind: 'project', scope: SCOPE, item: relevant, bm25Score: 4.8 },
    ],
    ['database', 'migrations', 'sqlite', 'secrets'],
    NOW,
  )

  assert.equal(result.selected.length, 1)
  assert.equal(result.selected[0].item.fact, 'mem:r1')
  assert.ok(result.selected[0].score >= MIN_RELEVANCE_SCORE)
  assert.equal(result.rejected[0].reason, 'filtered_coverage')
})

test('normalized BM25 remains invariant when raw BM25 magnitudes shift from cross-scope IDF', () => {
  const itemA = makeItem(10, 'mem:a', 'decision', 'Use bun test runner with strict coverage')
  const itemB = makeItem(11, 'mem:b', 'note', 'Note about runner scripts')

  const highIdf = rankMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: itemA, bm25Score: 8.0 },
      { scopeKind: 'project', scope: SCOPE, item: itemB, bm25Score: 2.0 },
    ],
    ['bun', 'test', 'runner'],
    NOW,
  )
  const skewedIdf = rankMemoryCandidates(
    [
      { scopeKind: 'project', scope: SCOPE, item: itemA, bm25Score: 0.8 },
      { scopeKind: 'project', scope: SCOPE, item: itemB, bm25Score: 0.2 },
    ],
    ['bun', 'test', 'runner'],
    NOW,
  )

  assert.equal(highIdf[0].item.fact, 'mem:a')
  assert.equal(skewedIdf[0].item.fact, 'mem:a')
  assert.equal(Number(highIdf[0].score.toFixed(4)), Number(skewedIdf[0].score.toFixed(4)))
})

test('formatReferenceBlock uses canonical kind+opaqueId sort and skips oversized items without mid-instruction truncation', () => {
  const block = formatReferenceBlock(
    [
      { scopeKind: 'project', kind: 'note', opaqueId: 'm_0000000002', body: 'Small note item' },
      { scopeKind: 'project', kind: 'decision', opaqueId: 'm_0000000009', body: 'Use modular boundaries' },
      { scopeKind: 'project', kind: 'procedure', opaqueId: 'm_0000000003', body: 'X'.repeat(300) },
    ],
    { maxChars: 240, maxItems: 6 },
  )

  assert.ok(block)
  assert.ok(!block.includes('XXX'))
  assert.ok(block.indexOf('[project/decision#m_0000000009]') < block.indexOf('[project/note#m_0000000002]'))
})

test('detectLexicalMisses surfaces zero-overlap synonym misses on labeled fixtures', () => {
  const corpus = [makeItem(1, 'mem:pkg', 'fact', 'package manager is bun')]
  const report = detectLexicalMisses(corpus, [
    { query: 'what tool installs dependencies here', expectedFact: 'mem:pkg' },
    { query: 'which package manager do we use', expectedFact: 'mem:pkg' },
  ])
  assert.equal(report.total, 2)
  assert.equal(report.zeroOverlapMisses, 1)
  assert.deepEqual(report.missedFacts, ['mem:pkg'])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/ranking-calibration.test.js`
Expected: FAIL because `evaluateMemoryCandidates`, `detectLexicalMisses`, and `#opaqueId` formatting are not implemented.

- [ ] **Step 3: Implement normalized BM25 ranking, coverage floor, canonical render order, and miss detection**

- In `src/storage/private-memory.ts`: add `searchTermsWithScores(scope, terms, { limit })` querying `-bm25(memory_fts) AS bm25_score` (`ORDER BY bm25_score DESC, m.id DESC`) and returning `{ item, bm25Score }[]`; keep `searchTerms()` delegating to it.
- In `src/retrieval/ranking.ts`:
  - Calibrate `MIN_RELEVANCE_SCORE = 0.42`.
  - Normalize `bm25Score` across `candidates` (`entry.bm25Score / maxBm25`, or fallback `1 / (1 + pos * 0.35)` only when `bm25Score` is absent).
  - Apply coverage floor: if `uniqueTerms.length >= 2`, require `hits >= 2 || overlapScore >= 0.34`; if `hits === 0`, skip before scoring; if coverage fails, push `{ candidate, reason: 'filtered_coverage', score }` to `rejected`.
  - Apply `score < MIN_RELEVANCE_SCORE` -> push `{ candidate, reason: 'filtered_threshold', score }` to `rejected`.
  - Implement `evaluateMemoryCandidates()`, `rankMemoryCandidates()`, and `detectLexicalMisses()` (using `buildSearchTerms` from `query.ts` to detect zero-overlap vs threshold misses on labeled fixtures).
- In `src/retrieval/query.ts`:
  - Update `formatReferenceBlock` item type to accept optional `opaqueId?: string`, render `- [${item.scopeKind}/${item.kind}${idSuffix}] ${safeBody}` (where `idSuffix` is `#${item.opaqueId}` when present), sort selected items canonically by `kindRank` (`decision`: 0, `procedure`: 1, `fact`: 2, `preference`: 3, `note`: 4, fallback 5) then `opaqueId` / `body`, and skip any item whose line would exceed `maxChars` without slicing inside the instruction.
- In `src/retrieval/context.ts`: use `searchTermsWithScores` when available (falling back to `searchTerms`), pass `bm25Score` to `evaluateMemoryCandidates()`, and pass `opaqueId` into `formatReferenceBlock()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/ranking-calibration.test.js tests/evaluation/baseline.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/private-memory.ts src/retrieval/ranking.ts src/retrieval/query.ts src/retrieval/context.ts tests/health/ranking-calibration.test.js
git commit -m "fix(retrieval): normalize FTS5 bm25 scoring, add coverage floor and canonical render"
```

---

### Task 4: Per-Turn Frozen `<novera-reference>` Block via `prompt` Hook `messageID` and Trailing Role

**Files:**
- Create: `src/retrieval/turn-cache.ts`
- Modify: `src/adapters/opencode/lifecycle.ts:53-60,170-202,334-386`
- Modify: `src/privacy/approvals.ts` (or expose `onHardInvalidation` callback when `forget`/`edit`/`grant.revoke` commits)
- Modify: `src/server.ts` (wire `invalidateScope(scope)` from `commit` to `lifecycle.invalidateScope`)
- Test: `tests/health/turn-cache.test.js`

**Interfaces:**
- Consumes: `SessionPrompt.messageID`, `SessionContext.messages`, `computeContextBudget`
- Produces:
  - `createTurnReferenceCache(maxSessions?: number)` in `src/retrieval/turn-cache.ts` with:
    - `decide(input: { sessionId: string; userMessageId?: string; trailingRole?: string; scopeKey: string; revisionVector: string; budgetKey: string }): { mode: 'recompute'; trigger: 'first_turn' | 'new_user_turn' | 'post_compaction' | 'scope_shift' | 'budget_shift' | 'hard_invalidation' } | { mode: 'reuse'; cachedBlock: string | undefined }`
    - `store(input: { sessionId: string; userMessageId?: string; scopeKey: string; revisionVector: string; budgetKey: string; block: string | undefined }): void`
    - `markPromptMessage(sessionId: string, messageId: string): void`
    - `markCompacted(sessionId: string): void`
    - `invalidateScope(scopeKey: string): void`
    - `deleteSession(sessionId: string): void`

- [ ] **Step 1: Write the failing test**

Create `tests/health/turn-cache.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { createTurnReferenceCache } from '../../dist/retrieval/turn-cache.js'

test('turn cache freezes block on tool continuations and recomputes only on valid admission triggers', () => {
  const cache = createTurnReferenceCache()
  const base = {
    sessionId: 's1',
    scopeKey: 'proj-1:/repo',
    revisionVector: 'r1',
    budgetKey: 'normal:600:6',
  }

  cache.markPromptMessage('s1', 'msg-u1')
  const first = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'user' })
  assert.deepEqual(first, { mode: 'recompute', trigger: 'first_turn' })
  cache.store({ ...base, userMessageId: 'msg-u1', block: '<novera-reference>A</novera-reference>' })

  // Tool continuation on same user message must reuse byte-for-byte even if revisionVector is unchanged
  const toolCont = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'tool' })
  assert.deepEqual(toolCont, { mode: 'reuse', cachedBlock: '<novera-reference>A</novera-reference>' })

  // Hard invalidation (e.g. forget/revoke) forces recompute even mid-turn
  cache.invalidateScope('proj-1:/repo')
  const afterForget = cache.decide({ ...base, userMessageId: 'msg-u1', trailingRole: 'tool' })
  assert.deepEqual(afterForget, { mode: 'recompute', trigger: 'hard_invalidation' })
  cache.store({ ...base, userMessageId: 'msg-u1', block: '<novera-reference>B</novera-reference>' })

  // New user turn recomputes
  cache.markPromptMessage('s1', 'msg-u2')
  const turn2 = cache.decide({ ...base, userMessageId: 'msg-u2', trailingRole: 'user' })
  assert.deepEqual(turn2, { mode: 'recompute', trigger: 'new_user_turn' })

  // Compaction forces recompute on next call
  cache.store({ ...base, userMessageId: 'msg-u2', block: '<novera-reference>C</novera-reference>' })
  cache.markCompacted('s1')
  const afterCompact = cache.decide({ ...base, userMessageId: 'msg-u2', trailingRole: 'assistant' })
  assert.deepEqual(afterCompact, { mode: 'recompute', trigger: 'post_compaction' })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/turn-cache.test.js`
Expected: FAIL with module not found (`dist/retrieval/turn-cache.js`).

- [ ] **Step 3: Implement `createTurnReferenceCache` and wire `prompt` + `context` + `invalidateScope` in `lifecycle.ts` and `server.ts`**

- In `src/retrieval/turn-cache.ts`: implement bounded LRU `Map` (max 64 sessions) tracking `{ userMessageId, scopeKey, revisionVector, budgetKey, block, compactedPending, invalidated }`.
  - Priority order of `decide()`: `hard_invalidation` (`invalidated` or `revisionVector` changed on hard-invalidated scope) -> `first_turn` -> `post_compaction` -> `scope_shift` -> `budget_shift` -> `new_user_turn` (only if `trailingRole === 'user'` or `userMessageId !== cached.userMessageId` when `trailingRole === 'user'`), else `reuse`.
- In `src/adapters/opencode/lifecycle.ts`:
  - Register `ctx.session.hook('prompt', async (event) => { turnCache.markPromptMessage(event.sessionID, String(event.messageID)) })`.
  - In `context` hook: read trailing role from `event.messages[event.messages.length - 1]?.role`, compute `budgetKey` and `revisionVector`, consult `turnCache.decide(...)`. On `reuse`, push `cachedBlock` (if defined) into `event.system` and enqueue a lightweight `reused` trace record without calling SQLite search/ranking. On `recompute`, call `retriever.retrieveForChat(...)` and `turnCache.store(...)`.
  - On `session.compaction.ended`, call `turnCache.markCompacted(ev.data.sessionID)`.
  - On `session.moved` / `session.deleted` (if subscribed), call `turnCache.deleteSession(ev.data.sessionID)`.
  - Return `invalidateScope(scopeId)` on `attachLifecycleHooks`, and invoke it from `src/server.ts` after `forget`/`edit`/`grant.revoke` commits (via `onScopeMutated` callback on `startLocalControlServer` / `approvals`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/turn-cache.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/retrieval/turn-cache.ts src/adapters/opencode/lifecycle.ts src/server.ts src/control/server.ts tests/health/turn-cache.test.js
git commit -m "feat(retrieval): freeze reference block per user turn via prompt messageID"
```

---

### Task 5: Buffered SQLite Admission Trace, Abstain Codes, and Auxiliary Surface Gating

**Files:**
- Create: `src/retrieval/admission-trace.ts`
- Modify: `src/storage/schema.ts:161-229`
- Modify: `src/storage/index.ts:16-92,164-212`
- Modify: `src/storage/private-memory.ts:175-205` (delete `admission_items` for forgotten fact)
- Modify: `src/storage/project-relink.ts:401-410` (delete `admission_events`, `admission_items`, `retrieval_metrics` on `move`)
- Modify: `src/retrieval/context.ts`
- Modify: `src/learning/scheduler.ts`
- Test: `tests/health/admission-trace.test.js`
- Test: `tests/health/admission-trace-bun.smoke.mjs`

**Interfaces:**
- Consumes: `SqliteDb` (`src/storage/db.ts`)
- Produces:
  - `ABSTAIN_REASONS`: `'no_candidates' | 'below_threshold' | 'duplicate_of_context' | 'already_known' | 'gate_blocked' | 'budget_too_small' | 'conflicted_only' | 'scope_unknown' | 'user_disabled' | 'holdout' | 'no_intent' | 'disabled_by_policy'`
  - `AdmissionSurface`: `'memory' | 'checkpoint' | 'proactive' | 'companion' | 'graphify'`
  - `SurfacePolicy`: `Partial<Record<AdmissionSurface, boolean>>` (default: `{ memory: true, checkpoint: true, proactive: false, companion: false, graphify: false }` during `0.1.x` evaluation unless explicitly enabled)
  - `createAdmissionTraceStore(db)` with:
    - `recordBatch(events: ReadonlyArray<AdmissionEventDraft>): number`
    - `listRecent(scope: string, opts?: { limit?: number; onlyAbstained?: boolean }): AdmissionTraceRecord[]`
    - `purgeByFact(scope: string, fact: string): number`
    - `pruneRetention(scope: string, nowMs?: number): number` (14 days or 5,000 events per scope, whichever comes first)
  - `createAdmissionTraceBuffer(store, maxBuffered?: number)` with `push(event)`, `flush(runImmediate)`, `snapshotPending(scope)`

- [ ] **Step 1: Write the failing test**

Create `tests/health/admission-trace.test.js` and `tests/health/admission-trace-bun.smoke.mjs`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { ABSTAIN_REASONS, createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'

test('retrieveForChat records closed abstain reasons for policy blocks, empty queries, and below-threshold candidates', () => {
  const persisted = []
  const traceBuffer = createAdmissionTraceBuffer({
    recordBatch(events) {
      persisted.push(...events)
      return events.length
    },
    listRecent: () => persisted,
    purgeByFact: () => 0,
    pruneRetention: () => 0,
  })

  const retriever = createContextRetriever({
    privateStore: {
      scopeRevision: () => '1:1:1:0',
      searchTerms: () => [],
      list: () => ({ items: [], total: 0 }),
    },
    grants: {
      policyRevision: () => 1,
      canDisclose: () => false,
    },
    learning: {
      learningRevision: () => '0:0:0:0:0:0',
      getSettings: () => ({ scope: '11111111-1111-4111-8111-111111111111', inferenceMode: 'offline', customModel: null, paused: false, localOnlyDisclosure: true, updatedAt: 0 }),
      listProcedures: () => [],
      hasProactiveNotice: () => false,
      recordProactiveNotice: () => {},
    },
    traceBuffer,
  })

  // 1. Policy block (localOnlyDisclosure + non-local destination)
  const r1 = retriever.retrieveForChat({
    projectScope: '11111111-1111-4111-8111-111111111111',
    sessionId: 's1',
    queryText: 'run tests',
    destination: 'openai/gpt-5',
    isApprovedLocal: false,
    nowMs: 1000,
  })
  assert.equal(r1, undefined)

  // 2. Empty intent
  const r2 = retriever.retrieveForChat({
    projectScope: '11111111-1111-4111-8111-111111111111',
    sessionId: 's1',
    queryText: 'please the and',
    destination: 'local/m',
    isApprovedLocal: true,
    nowMs: 2000,
  })
  assert.equal(r2, undefined)

  assert.equal(persisted.length, 0) // buffered, zero hot-path writes
  assert.equal(traceBuffer.snapshotPending('11111111-1111-4111-8111-111111111111').length, 2)
  assert.equal(traceBuffer.snapshotPending('11111111-1111-4111-8111-111111111111')[0].abstainReason, 'disabled_by_policy')
  assert.equal(traceBuffer.snapshotPending('11111111-1111-4111-8111-111111111111')[1].abstainReason, 'no_intent')
  assert.ok(ABSTAIN_REASONS.includes('below_threshold'))

  traceBuffer.flush((fn) => fn())
  assert.equal(persisted.length, 2)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/admission-trace.test.js`
Expected: FAIL with module not found (`dist/retrieval/admission-trace.js`).

- [ ] **Step 3: Implement `ADMISSION_SCHEMA_V10`, `admission-trace.ts`, surface gates, and purge/relink updates**

- In `src/storage/schema.ts`: add `ADMISSION_SCHEMA_V10`:
  - `admission_events(id TEXT PRIMARY KEY, scope TEXT NOT NULL, session_hash TEXT NOT NULL, turn_id TEXT NOT NULL, trigger_kind TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('injected','abstained','reused','skipped_slow','error')), abstain_reason TEXT, query_term_count INTEGER NOT NULL, candidate_count INTEGER NOT NULL, selected_count INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms INTEGER NOT NULL, injection_position TEXT NOT NULL CHECK(injection_position IN ('system','user_tail')), created_at INTEGER NOT NULL) STRICT`
  - Index `admission_events_scope_created ON admission_events(scope, created_at DESC)`
  - `admission_items(event_id TEXT NOT NULL, scope TEXT NOT NULL, opaque_id TEXT NOT NULL, memory_fact TEXT, surface TEXT NOT NULL CHECK(surface IN ('memory','checkpoint','proactive','companion','graphify')), decision TEXT NOT NULL CHECK(decision IN ('injected','filtered_threshold','filtered_coverage','filtered_budget','filtered_grant','filtered_duplicate','filtered_revision')), score REAL, rank_pos INTEGER, PRIMARY KEY(event_id, surface, opaque_id), FOREIGN KEY(event_id) REFERENCES admission_events(id) ON DELETE CASCADE) STRICT`
  - Index `admission_items_fact ON admission_items(scope, memory_fact)`
  - Add `V10_SCHEMA_OBJECTS` and append `ADMISSION_SCHEMA_V10` to `MIGRATIONS`.
- In `src/storage/index.ts`: add `version === 10` check in `checkSchema()` (including column verification) and expose `admission: activeDb ? createAdmissionTraceStore(wrapBunDatabase(activeDb)) : undefined`.
- In `src/retrieval/admission-trace.ts`: implement `ABSTAIN_REASONS`, `createAdmissionTraceStore`, and `createAdmissionTraceBuffer` (using SHA-256 keyed/truncated `session_hash`, never storing raw query text or secrets).
- In `src/retrieval/context.ts`: gate `proactive`, `companion`, and `graphify` behind `surfacePolicy` (default off unless enabled via settings/input), record every evaluated item across all surfaces into `AdmissionItemDraft[]`, and emit a buffered `AdmissionEventDraft` on every return path (including `disabled_by_policy`, `no_intent`, `gate_blocked`, `below_threshold`, `no_candidates`, `budget_too_small`, `filtered_revision`).
- In `src/storage/private-memory.ts` (`forget`) and `src/storage/project-relink.ts` (`move` delete list): delete matching `admission_items` (`WHERE scope=? AND memory_fact=?`) on `forget()` and delete `admission_items`, `admission_events`, `retrieval_metrics` on `relinkProjectScope` `mode === 'move'`.
- In `src/learning/scheduler.ts`: flush `traceBuffer`, `metricsBuffer`, and `proactiveNoticeBuffer` during idle `runNow()`, and run `pruneAdmissionTrace(scope, currentTs)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/admission-trace.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/schema.ts src/storage/index.ts src/storage/private-memory.ts src/storage/project-relink.ts src/retrieval/admission-trace.ts src/retrieval/context.ts src/learning/scheduler.ts tests/health/admission-trace.test.js tests/health/admission-trace-bun.smoke.mjs
git commit -m "feat(retrieval): add buffered SQLite admission trace, abstain codes, and surface gates"
```

---

### Task 6: Control IPC and TUI Why-Injected / Why-Empty / Near-Miss View

**Files:**
- Modify: `src/control/protocol.ts:197-313` (`read.admission`)
- Modify: `src/control/server.ts:144-154` (flush or merge buffered trace on `read.admission`)
- Modify: `src/privacy/approval-reads.ts:39-52,164-203` (`readAdmission`)
- Modify: `src/privacy/approvals.ts:107-125,448-472`
- Modify: `src/ui/commands.ts:13-68` (add `'why'` subcommand)
- Create: `src/ui/admission.ts`
- Modify: `src/ui/controls.ts:153-163` and `src/ui/panel.tsx:128-149`
- Test: `tests/health/admission-ui.test.js`

**Interfaces:**
- Consumes: `AdmissionTraceStore.listRecent`, `AdmissionTraceBuffer.snapshotPending`, `PrivateMemoryStore.resolveByOpaqueId`
- Produces:
  - ControlRequest op `'read.admission'`: `{ scopeKind: 'project', limit?: number, onlyAbstained?: boolean }`
  - `readAdmission(projectScope, input)` returning `{ events: Array<AdmissionTraceView> }` where each event includes `outcome`, `abstainReason`, `triggerKind`, `queryTermCount`, `estimatedTokens`, `latencyMs`, and item diagnostics (`opaqueId`, `surface`, `decision`, `score`, `kind`, and sanitized short label resolved ONLY over local-owner IPC; never raw user query text and never emitted to JSONL ops log).
  - `formatAdmissionWhyLines(events)`: deterministic human-readable formatter for why-injected, why-empty, and near-miss (`filtered_threshold` / `filtered_coverage` / `filtered_budget`) items.

- [ ] **Step 1: Write the failing test**

Create `tests/health/admission-ui.test.js`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { ControlRequest } from '../../dist/control/protocol.js'
import { isPrivateCommand } from '../../dist/ui/commands.js'
import { formatAdmissionWhyLines } from '../../dist/ui/admission.js'

test('read.admission IPC contract, /novera why command, and why-injected/why-empty formatting work without raw query text', () => {
  assert.equal(isPrivateCommand('why'), true)
  const parsed = ControlRequest.safeParse({
    id: 'req-1',
    token: 'a'.repeat(64),
    op: 'read.admission',
    payload: { scopeKind: 'project', limit: 10 },
  })
  assert.equal(parsed.success, true)

  const lines = formatAdmissionWhyLines([
    {
      id: 'ev-1',
      triggerKind: 'new_user_turn',
      outcome: 'abstained',
      abstainReason: 'below_threshold',
      queryTermCount: 3,
      candidateCount: 2,
      selectedCount: 0,
      estimatedTokens: 0,
      latencyMs: 2,
      createdAt: 1_750_000_000_000,
      items: [
        { opaqueId: 'm_1234567890', surface: 'memory', decision: 'filtered_coverage', score: 0.31, kind: 'note' },
      ],
    },
  ])

  const text = lines.join('\n')
  assert.ok(text.includes('abstained: below_threshold'))
  assert.ok(text.includes('m_1234567890'))
  assert.ok(text.includes('filtered_coverage'))
  assert.ok(text.includes('0.31'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test tests/health/admission-ui.test.js`
Expected: FAIL (`isPrivateCommand('why')` is false and `dist/ui/admission.js` missing).

- [ ] **Step 3: Implement `read.admission` IPC, `readAdmission()`, `src/ui/admission.ts`, and panel summary**

- Update `src/control/protocol.ts` to add `op: 'read.admission'`.
- Update `src/privacy/approval-reads.ts` and `src/privacy/approvals.ts` to expose `readAdmission()` merging `traceBuffer.snapshotPending(projectScope)` + `admissionStore.listRecent(projectScope)`, enriching item `kind` via `privateStore.resolveByOpaqueId` (staying strictly inside local-owner IPC, with zero query text stored or returned).
- Update `src/control/server.ts` to dispatch `read.admission`.
- Update `src/ui/commands.ts` (`'why'`, `'Overview'`, `'private'`), create `src/ui/admission.ts` (`runWhyCommand`, `formatAdmissionWhyLines`), wire into `src/ui/controls.ts` and `src/ui/panel.tsx` (last-turn outcome + abstain reason / near-miss summary).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build && node --test tests/health/admission-ui.test.js tests/health/ui.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/control/protocol.ts src/control/server.ts src/privacy/approval-reads.ts src/privacy/approvals.ts src/ui/commands.ts src/ui/admission.ts src/ui/controls.ts src/ui/panel.tsx tests/health/admission-ui.test.js
git commit -m "feat(ui): add Control IPC and TUI why-injected and why-empty views"
```

---

### Task 7: Bun-Backed SQLite Eval v0, 10-Scenario Paired Live A/B/D Benchmark, and Pre-Gate

**Files:**
- Create: `tests/evaluation/fixtures/eval-v0-corpus.json`
- Create: `tests/evaluation/fixtures/live-abd-scenarios.json`
- Create: `tests/evaluation/eval-v0.bun.mjs`
- Create: `tests/evaluation/live-abd-benchmark.mjs`
- Modify: `package.json:42-47` (`eval:bun` script)
- Modify: `docs/ARCHITECTURE.md`
- Test: `tests/evaluation/baseline.test.js` (keep green under `node --test`) and `tests/evaluation/eval-v0.bun.mjs` (under `bun`)

**Interfaces:**
- Consumes: `openStorage`, `createContextRetriever`, `evaluateMemoryCandidates`, `detectLexicalMisses`, `createTurnReferenceCache`
- Produces:
  - Deterministic Eval v0 JSON report: `{ arms: { A, B, C, D }, injectionPosition: { system, user_tail }, zeroOverlapMisses, thresholdMisses, irrelevantInjections, hotPathDbWrites, midTurnMutations }`
  - 10-scenario paired live A/B/D benchmark harness (`Arm A`: No memory, `Arm B`: Static `AGENTS.md`, `Arm D`: Novera active) evaluating convention recall, stale-follow rate, distractor rate, discovery tool calls, and token overhead against the falsifiable `alpha.3` pre-gate.

- [ ] **Step 1: Write the failing Eval v0 + live benchmark fixture & test harness**

1. Create `tests/evaluation/fixtures/eval-v0-corpus.json` with at least 12 memories across 2 project scopes (to exercise cross-scope IDF skew), including conventions, superseded stale revisions, single-token distractors, and 16 labeled scenarios (positive lexical, positive zero-overlap synonym, negative distractor, stale-override).
2. Create `tests/evaluation/fixtures/live-abd-scenarios.json` with 10 scenarios (4 convention/tooling recovery, 2 stale-vs-fresh override, 2 multi-turn tool continuation freeze checks, 2 unrelated distractor prompts) specifying expected convention adherence, max discovery tool calls, and `AGENTS.md` baseline content.
3. Create `tests/evaluation/eval-v0.bun.mjs` opening real `bun:sqlite` via `openStorage()` in a temp `XDG_DATA_HOME`, inserting the 2-scope corpus, running Arms A/B/C/D and `system` vs `user_tail` position tests, counting SQLite `data_version` / statement hooks to assert `hotPathDbWrites === 0`, verifying `irrelevantInjections === 0`, `midTurnMutations === 0`, and logging `zeroOverlapMisses`.
4. Create `tests/evaluation/live-abd-benchmark.mjs` accepting a pluggable model/runner adapter (with a deterministic replay mock for CI and live OpenCode runner mode via `--live`) and computing the pre-gate verdict:
   - Pass criteria before `0.1.3-alpha.3` starts:
     1. `irrelevantInjections === 0`
     2. `hotPathDbWrites === 0` and `midTurnMutations === 0`
     3. Lexical-overlap positive recall >= 90% (and log `zeroOverlapMisses` to evaluate if vector search is warranted)
     4. Arm D beats Arm A on convention recall/avoidable errors AND either beats Arm B (`AGENTS.md`) on dynamic scoped recall OR cuts discovery tool calls >= 20% at <= Arm B token budget with 0 stale-follow errors.
   - Gate failure rule documented in script output and README/docs: if Arm D fails to beat or reduce discovery calls vs Arm B, simplify scoring/surfaces in `alpha.2` and DO NOT proceed to `alpha.3` schema migrations until resolved.

- [ ] **Step 2: Run Eval v0 to verify failure before fixtures/wiring are complete**

Run: `npm run build && bun test tests/evaluation/eval-v0.bun.mjs` (or if `bun` is not installed on host PATH, install/check in CI runner; verify Node `npm run eval` passes first)
Expected: FAIL before fixtures/eval runner wiring are added, or reports missing Bun runtime if `bun` is absent locally.

- [ ] **Step 3: Implement Eval v0 fixtures, `eval-v0.bun.mjs`, `live-abd-benchmark.mjs`, `package.json` `eval:bun` script, and `docs/ARCHITECTURE.md` updates**

- Populate `eval-v0-corpus.json`, `live-abd-scenarios.json`, `eval-v0.bun.mjs`, and `live-abd-benchmark.mjs`.
- Add `"eval:bun": "npm run build && bun test tests/evaluation/eval-v0.bun.mjs"` to `package.json`.
- Update `docs/ARCHITECTURE.md` with one-line descriptions for `src/storage/opaque-id.ts`, `src/retrieval/turn-cache.ts`, `src/retrieval/admission-trace.ts`, and `src/ui/admission.ts`.

- [ ] **Step 4: Run verification suite**

Run:
- `npm run build`
- `node --test tests/health/*.test.js tests/evaluation/baseline.test.js`
- `node tests/evaluation/live-abd-benchmark.mjs --replay`
- `bun test tests/evaluation/eval-v0.bun.mjs` (on Bun-enabled host/CI)
Expected: All `node --test` suites PASS, `--replay` benchmark prints pre-gate verdict, and `eval-v0.bun.mjs` PASSES under Bun with `hotPathDbWrites: 0`, `midTurnMutations: 0`, `irrelevantInjections: 0`.

- [ ] **Step 5: Commit**

```bash
git add package.json docs/ARCHITECTURE.md tests/evaluation/fixtures/eval-v0-corpus.json tests/evaluation/fixtures/live-abd-scenarios.json tests/evaluation/eval-v0.bun.mjs tests/evaluation/live-abd-benchmark.mjs
git commit -m "test(eval): add Bun SQLite Eval v0, 10-scenario live A/B/D benchmark, and alpha.3 pre-gate"
```

---

## Self-Review

1. **Spec coverage**: Hot-path DB writes removed (`metrics-store.ts`, `proactive_notices`, `refreshManualSkills`), buffered admission trace flushed at idle, normalized BM25 + coverage floor + canonical render order + labeled zero-overlap miss detection, frozen per-turn block via `prompt` `messageID` + trailing role, stable opaque IDs independent of rowid reuse, Control IPC/TUI why-injected/why-empty without leaking query text or ops-log IDs, Bun SQLite Eval v0 + 10-scenario live A/B/D benchmark + falsifiable pre-gate before `alpha.3`. All covered.
2. **Step scan**: Every task has failing test code, exact failure expectation, exact signatures/paths/values, verification command, and commit. No "TBD" or code transcripts.
3. **Type consistency**: `deriveOpaqueMemoryId`, `PrivateMemoryItem.opaqueId`, `evaluateMemoryCandidates`, `createTurnReferenceCache`, `createAdmissionTraceStore`, `createAdmissionTraceBuffer`, `createMetricsBuffer` match across Tasks 1-7.
4. **Review Focus**: All 5 edge cases (single-token distractor, cross-scope IDF drift, rowid reuse after `forget`, hard invalidation mid-turn, zero-overlap labeled miss detection) are pinned by explicit tests in Tasks 2, 3, 4, and 7.
5. **Proportion**: Concise plan with exact decisions, schemas, and signatures without duplicating full implementation bodies.
