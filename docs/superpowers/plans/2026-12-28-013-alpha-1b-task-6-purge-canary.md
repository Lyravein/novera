# Novera 0.1.3-alpha.1b Task 6 implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. Track progress with the checkboxes below.

**Goal:** Prove that approved deletion removes synthetic private content from live storage, prevents resurrection on restore and preserves unrelated data. Stop before Alpha 2 if any required check fails or remains unverified.

**Architecture:** Exercise production approval wiring, real SQLite transactions, on-disk storage and the isolated OpenCode health fixture. Keep schema V9, existing dependencies, approval rules and public interfaces unchanged.

**Tech stack:** TypeScript, Node test runner, node:sqlite, Bun SQLite through OpenCode, Python PTY fixtures.

**Starting point:** Task 5 landed in `6836bc0`. Read [the original Task 6](2026-12-16-013-alpha-1b-purge-and-tombstones.md#task-6-end-to-end-synthetic-purge-canary-verification-and-stop-criterion-gate) and [the design stop criterion](../specs/2026-12-16-novera-0-1x-design.md). This document covers Task 6 only. Use disposable test roots and synthetic data exclusively. Do not run cleanup against the developer's data.

## 1. Establish the baseline and reproduce the application path

- [x] Check Git status and the local host version. Preserve unrelated drafts. Run the existing focused tests before editing.

```bash
git status --short --branch
opencode --version
npm run build
node --test tests/health/{purge-scope,purge-sqlite,restore-exclusions,session-purge}.test.js
```

- [x] Add `tests/health/purge-canary.test.js`. Use a fresh file-backed database per test, migrations, foreign keys, WAL and real BEGIN IMMEDIATE, COMMIT and ROLLBACK as in `session-purge.test.js`. Support nested transactions with savepoints if needed. Do not copy the no-op transaction shim in `restore-exclusions.test.js`. Register cleanup for connections, log state and temporary roots even on failure.
- [x] Add a regression through the same approval dependency assembly used by the server. In `src/server.ts`, the current call to `createApprovalService` supplies neither `db` nor `purge`. Direct tests inject a database and can mask this difference. Exercise both actions through a registered owner channel, checking preview, commit and replay denial. Add a real local control request to the isolated health fixture using the production service. Confirm it does not instantiate an independently wired substitute.

```js
function approve(approvals, viewer, scope, action) {
  const preview = approvals.preview(viewer, scope, action)
  assert.equal(preview.ok, true)
  const { planId, planHash } = preview.data
  const commit = () => approvals.commit(viewer, scope, { planId, planHash })
  const result = commit()
  assert.equal(result.ok, true)
  assert.equal(commit().ok, false)
  return result.data
}
```

- [x] Record the first failing assertion. Check that stale previews have no side effects. If the application path fails, supply a wrapped active database from storage to the approval service. Keep it internal and never send it over IPC.
- [x] Verify transaction order. Approval commits already run inside `privateStore.runImmediate`. The purge helpers currently truncate WAL and clean files after their own inner transaction. If nested, defer these operations until the outer commit succeeds. Preserve revision checks and deletion in one transaction. Test rollback leaves files intact, successful cleanup reports the actual result, and a busy reader sets Doctor's pending flag until a successful retry. Do not weaken approval checks or suppress errors to pass.

## 2. Prove removal on each surface

- [x] Use distinct lowercase-safe suffixes per fixture. Seed a second project and unrelated same-project rows with distinct controls. Require a positive precondition for each stored marker, then assert its absence after its own deletion path. Do not run a subsequent content scan to hide a failed forget-by-ID assertion.

| Fixture | Setup and required proof |
| --- | --- |
| Explicit memory | Remember a note, export it, forget its fact through approval. Verify all revisions, FTS matches and raw bytes disappear. |
| Edited memory | Redact the original body with default edit behavior. Check its old bytes before any broad purge. Separately retain an inactive revision intentionally and prove content purge removes it. |
| Verified observation | Use valid UUIDs and an allowed runner through scopedMemory.prepare. Check linked evidence and orphan observation counts by source. Do not use an invalid free-text runner or require exclusion IDs to vanish. |
| Automated checkpoint | Feed a tagged prompt and model summary through Task 5 hooks. Assert no tag is persisted at creation. Seed a separate legacy checkpoint containing a marker to prove actual removal. |
| Episode | Record a tagged situation and assert the matching episode disappears while an unrelated episode survives. |
| Procedure | Seed tagged guidance with linked evidence. Check procedure and evidence removal or reconciliation, including surviving unrelated evidence. |
| Skills | Stage and publish tagged skills using the existing publisher fixtures. Check skill rows, versions, active references and both learned and staging directories. |
| Learning job | Seed a marked payload with an unrelated work key. Verify the payload alone causes deletion and an unrelated job survives. |
| Backup and logs | Export a real ZIP, create a pre-purge SQLite snapshot and put controlled synthetic lines in active and rotated operations logs. Verify log cleanup and the separate archive lifecycle below. |

- [x] Reuse fixture patterns in `purge-scope.test.js` and `purge-sqlite.test.js`. Use the real approval actions for user operations. For content scans group related rows under one unique query prefix. Test a direct storage call only for an isolated low-level guarantee.

```js
const tag = (name) => 'SYNTH_CANARY_ALPHA1B_' + name
const forget = (fact) => ({ type: 'forget', scopeKind: 'project', fact })
const scan = (query) => ({ type: 'purge.content', scopeKind: 'project', query })
function assertAbsent(bytes, marker, surface) {
  for (const variant of new Set([marker, marker.toLowerCase()])) {
    assert.equal(bytes.includes(Buffer.from(variant)), false, surface)
  }
}
```

- [x] Prove the detector catches a planted marker before asserting zero matches. Inspect active and inactive rows, FTS5 MATCH results, `memory_fts_content`, `memory_fts_data` and other existing FTS shadow tables including blobs. Check normalized FTS terms as well as exact bytes. Inspect the live database and WAL before closing the last connection, after successful TRUNCATE. A missing WAL is acceptable after truncation. A busy WAL is pending, never a pass. Reopen and repeat logical checks.
- [x] Scan all regular files below the isolated learned, staging and log roots without following symlinks. Verify unrelated controls remain readable. Report only fixture labels and surface names. Never print raw file contents. Keep every source module under 500 lines.

## 3. Prove archive behavior and extend live checks

- [x] Follow `restore-exclusions.test.js`. Keep a copy of the pre-purge ZIP outside the managed root within the temporary fixture. Use explicit file mtimes so old artifacts precede last_purge_at. Verify Doctor flags the old ZIP and snapshot, preview alone preserves them, approved purge.artifacts removes both, and newer files survive.
- [x] Copy the preserved ZIP back to the managed backup directory for staging. Assert both preview and applied merge skip the excluded record, including a changed fact ID with identical normalized content. Verify zero resurrected rows and bytes. Remove the copied fixture before scanning managed files. Only after the clean-state assertions, explicitly remember the same content and confirm success.
- [x] Extend the existing file check in `tests/health/run.py` around line 145. Keep its four synthetic markers, existing trace and database checks, and V9 migration assertions already present. Use the same checks after the final fixture writes. Exclude symlink roots and descendants. Verify expected log and skill fixtures actually exist in the test that plants them.

```python
for root in (db.parent / 'logs', db.parent / 'skills'):
    if root.is_dir() and not root.is_symlink():
        for path in root.rglob('*'):
            if not path.is_symlink() and path.is_file():
                data = path.read_bytes()
                for marker in (b'SENSITIVE_CANARY', b'CANARY_SECRET', b'CANARY_ENV_SECRET', b'CANARY_BACKUP'):
                    assert marker not in data, 'Synthetic marker found in ' + root.name
```

## 4. Verify and hand off

- [x] Run the focused test after every fix. Then run all required checks from the repository root.

```bash
npm run build
node --test tests/health/purge-canary.test.js
npm run check:boundaries
node --test tests/health/*.test.js tests/evaluation/*.test.js
python3 tests/health/run.py
git diff --check
```

- [x] The live runner pins OpenCode 2.5.1 and sets its own PATH. The previous session found 2.6.7 locally. Use an isolated matching host where available. Report a different-version run separately and leave the pinned check unverified if unavailable. Keep all version, PID and privacy assertions intact. IPC and PTY tests require local socket access.
- [x] Record test counts, skips, version, zero-byte results by surface and any unresolved failures. If a check fails, fix the narrow cause, repeat the affected test and rerun the full gate. Leave Task 6 open and Alpha 2 blocked if results are incomplete.
- [x] Only after passing, mark Task 6 complete in the original Alpha 1b plan. Review the diff and stage only relevant files. Suggested commit message is `test(alpha1b): verify end-to-end purge and restore isolation`. Leave Alpha 2 implementation and any push for explicit follow-up.

## Verification record, 2026-12-28

The Alpha 1b stop criterion passed on Linux x64. Alpha 2 remains unstarted.

The first live failure was the database and WAL byte check immediately after approved forget. Search returned no matches, but the marker was still on disk. The shared server assembly also failed the Node content purge commit. After wiring the active database, an injected outer rollback exposed premature log deletion. Cleanup now runs after commit. Further regressions cover stale artifact lists, cleanup errors and reloading skills after removal.

| Check | Result |
| --- | --- |
| Baseline at 6836bc0 | Build and four focused test files passed. |
| Build and module boundaries | Passed with zero violations. Schema V9 and dependencies unchanged. |
| Focused canaries | 8 passed, 0 failed, 0 skipped. |
| All Node health and evaluation tests, Node 26.15.0 | 92 total, 91 passed, 0 failed. The Windows-only named-pipe IPC test was skipped by its platform guard. |
| Isolated OpenCode 2.5.1, Python 3.14.10 | 35 live checks passed, including production IPC, PTY, PID and version checks, migration and recovery. The installed 2.6.7 host was used only for a version check. |
| Diff whitespace | Passed. |

| Surface | Synthetic marker result |
| --- | --- |
| Active and inactive SQLite rows, derived rows and database file | 0 remaining bytes. Unrelated controls survived and logical checks passed after reopening. |
| FTS5 content, data blobs and other shadow tables | 0 remaining bytes, 0 search matches and no retained marker terms. |
| WAL before closing the last connection | 0 remaining marker bytes after successful truncation. A held reader kept Doctor pending until a successful retry. |
| Learned and staged skill files, active and rotated operational logs | 0 remaining marker bytes. Rollback preserved files and unrelated controls remained readable. |
| Old ZIP and snapshot | Both retained until approval, then removed. Newer files survived. |
| Merge from each preserved archive | 1 excluded record, 0 imports and 0 resurrected marker bytes per merge, including a changed fact ID and normalized whitespace. Explicit re-entry succeeded afterward. |

To use an isolated host, set `NOVERA_OPENCODE_BIN` to the absolute path of the 2.5.1 executable named `opencode` before running `python3 tests/health/run.py`. The runner verifies the server PID and version.
