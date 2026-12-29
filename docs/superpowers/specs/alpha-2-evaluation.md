# Alpha 2 evaluation

**Alpha 2 gate verdict: `pass`.** All 30 live runs completed across 10 matched A/B/D triplets. Novera answered 9/10 scenarios correctly, matched the static guide on all four warm cases and improved on it for changed conventions. Alpha 3 requires a separate decision to start.

The [December 28 plan](../plans/2026-12-28-013-alpha-2-admission-ranking-and-eval.md) requires both host checks and measured model outcomes. The maintainer ran the build, GUI tests, OpenCode checks and live benchmark in a local terminal and supplied the results below. Those results resolve the earlier sandbox failures. Offline results and replay are recorded separately.

## Reproduction scope

- Branch `alpha2/admission-ranking-eval` at `b77d40bb52decabd825710e81235be6e640e86ca` plus the working tree with Task 5 repairs and Tasks 6 and 7.
- Linux x64, Node 26.15.0, Bun 1.4.5, isolated OpenCode 2.5.1. Frozen fixture revision `385ffe2209ca0896`, clock 1750000000000 ms. All project data are synthetic.
- Authorized model `9router/agentrouter-bridge/deepseek-v4.1-flash`. Each live scenario used an independent copy per arm, rotating A/B/D order, a six-step limit and a 120-second timeout.

## Verification

| Check | Outcome | Evidence |
| --- | --- | --- |
| Build, type check, boundaries, Git whitespace | Pass | Build, no-emit type check, boundary check and diff checks passed. |
| Node health and evaluation | Pass | Both GUI IPC tests passed on the host (2/2). The full Node preflight passed. The earlier sandbox run passed 219 other tests and skipped one Windows-only test on Linux. |
| Targeted privacy checks | Pass | Purge, session cleanup, owner reads, auto-save and disclosure suites passed. |
| Bun | Pass | 3/3 admission smoke tests and 2/2 evaluation tests. The hook test exercised all 30 scenario/arm combinations locally without a model. |
| OpenCode health and payload audit | Pass | OpenCode 2.5.1 passed the snapshot migration checks through V10, PTY controls including `/novera why` after purge, privacy and deletion checks, hook payloads, continuations and plugin disposal. |
| Replay | unverified | 30/30 synthetic rows, 10/10 triplets. Scorer check only. |
| Live | pass | 30/30 runs and 10/10 triplets completed. All seven checks returned true (`build`, `boundaries`, `node`, `privacy`, `bun`, `health` and `audit`). |

The isolated Bun migration kept the original V9 connection open with committed WAL pages. Both the V9 snapshot and the upgraded V10 database passed integrity and foreign key checks and preserved the FTS entry, evidence and restore exclusion.

The focused Node run passed 54/54 tests for capture, learning, auto-save and gate scoring. Regression cases cover Python option combinations that exit or run code before a trailing module argument, ambiguous Vitest invocations and automatic facts conflicting with manual decisions in either order. The scorer rejects a different model or fixture revision and preserves a privacy violation even if the affected request aborts.

## Offline retrieval

Bun SQLite ran 16 cases per arm. Correct means the expected active text was present or the unrelated case received no context. Stale counts refer to the two changed conventions. Overhead uses the text length estimate per case, counted once across the placement comparison. These are context measurements, independent of generated answers.

| Arm | Correct | Nonempty retrievals | Rendered | Estimated extra tokens | Stale defaults |
| --- | ---: | ---: | ---: | ---: | ---: |
| A, no memory | 2/16 | 0 | 0/16 | 0 | 0/2 |
| B, static guide | 10/16 | 0 | 16/16 | 1840 | 2/2 |
| C, evaluation only | 2/16 | 12 | 0/16 | 0 | 0/2 |
| D, active memory | 14/16 | 12 | 12/16 | 678 | 0/2 |

D recalled 10/10 lexical positives and 2/2 current overrides. Both zero-overlap cases missed, one for the test runner and one for the backup folder. There were zero threshold and budget misses. Neither distractor received context (0/2). The harness checked 28 rendered blocks in each position, system and user tail. Production traces used system placement in 64/64 attempts.

## Live DeepSeek results

Each recall column shows correct final answers over eligible scenarios. Discovery counts read attempts on the four warm cases. Overhead estimates the extra context tokens across all ten cases per arm. The terminal summary did not include total model usage or the exact number of live routine continuations.

| Arm | Warm | Dynamic | Multi-tool | Distractor | Correct | Discovery | Overhead | Cases with errors | Stale follows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A, no memory | 0/4 | 0/2 | 0/2 | 1/2 | 1/10 | 59 | 0 | 9/10 | 0/2 |
| B, static guide | 4/4 | 0/2 | 2/2 | 1/2 | 7/10 | 0 | 1610 | 3/10 | 2/2 |
| D, Novera | 4/4 | 1/2 | 2/2 | 2/2 | 9/10 | 17 | 1303 | 4/10 | 0/2 |

Novera missed `signing` without following the stale convention. The final answers for `bundles`, `cache` and `schema` were correct after intermediate read errors. The scorer counts a case once if any read fails or the final answer is wrong. That explains the four error cases despite only one wrong answer. B made zero warm discovery calls, so percentage savings against B are undefined.

## Gate decisions

| Required row | Status | Measurement |
| --- | --- | --- |
| Evidence complete | Pass | 7/7 checks passed and 10/10 live triplets completed on the pinned host and model. |
| Privacy and stability | Pass | Zero leaked markers or mid-turn mutations across offline and live checks. Offline recorded zero hot-path writes, 0/32 routine mutations and 0/1 stale blocks after revocation. |
| Relevance | Pass | 10/10 lexical hits against a 9/10 minimum, zero irrelevant injections and 0/2 paired distractor regressions against A. |
| Warm usefulness | Pass | D matched B at 4/4. The recall criterion suffices without discovery savings. |
| December 16 acceptance | Pass | D beat A on warm recall (4/4 vs 0/4) and errors (4/10 vs 9/10). D beat B on dynamic recall (1/2 vs 0/2) with zero stale follows. |

## Final review

The read-only review reran 132 focused Node tests successfully. A separate in-memory SQLite check reproduced one retrieval regression outside the frozen scenarios. With an open checkpoint from another session, changing its goal from `Refactor parser` to `Refactor constructor` caused the unrelated query `violet icons` to lose its matching memory. Restoring the original goal restored retrieval. The admission outcomes were `injected`, `error` and `injected`.

**P2 resolved.** `buildSearchTerms` now expands only aliases defined directly on the alias table. Checkpoints containing `constructor`, `__proto__`, `toString` or `valueOf` preserve relevant memory retrieval. Regression tests also verify term normalization, alias order and the 12-term limit. The original SQLite reproduction now records three consecutive `injected` outcomes.

The build, type check, module boundaries, 163 focused Node tests and 5 Bun tests passed after the fix. The 30 live runs reported above preceded this fix and were not repeated.
