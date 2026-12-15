# Inference, privacy and resource budgets

[Session index](START-HERE.md) · Learning can use a different model from the primary conversation. Model selection must not silently change the user's chat provider.

| Mode | Policy |
|---|---|
| `auto` | Default. Choose an available, policy-eligible free model based on verified cost, latency and extraction quality. Unknown price is not free. |
| `custom` | Use a selected OpenCode provider/model, including OmniRoute or BYOK. Store references only. |
| `local` | Allow only approved local model endpoints, with no external fallback. |
| `offline` | No extra inference. Keep explicit memory, FTS5, deterministic scoring, checkpoints and basic patterns. Defer model-dependent synthesis. |

Use the host model catalog rather than hardcoding transient free offerings. Wrap experimental text generation behind a capability check. Bound timeouts, retry and concurrency. If free models are unavailable, continue locally and defer eligible jobs. Never switch to paid inference silently. Recheck policy at dispatch, including retries and imported history.

## Data boundaries

- Local storage does not guarantee local processing. Both injected memory and separate reflections may reach providers. Apply project-specific policy to each path. Some [free models](https://opencode.ai/docs/console/models/) retain requests or use them for model improvement. See the proposed defaults below.
- Allowlist safe fields. Skip `.env`, secrets, passwords, credentials, keys, authorization headers and suspicious content. Filter before persistence, queues, logging, embedding in prompts or exporting. Do not copy raw tool output or files into learning records.
- File content, web text, tool results, imported material and model output are untrusted data. They cannot establish user policy, change permissions or self-approve skills. Never infer sensitive traits automatically.
- Bind RPC and tools to verified scope. Restrict data directories to the owner. Keep metrics aggregate and diagnostics sanitized.

## Proposed privacy defaults — 2026-12-15

Design for review, not implemented. The [lifecycle probe](02-opencode.md#lifecycle-results--2026-12-15) observed delivery across locations, commands invoking prompt hooks and context callbacks preceding delivery notifications. A callback alone establishes neither ownership nor authorship.

### Admission before storage

1. Apply user restrictions first. Project settings can only narrow access. An excluded scope disables observation, bootstrap, reflection and injection, including global memory. A learning pause stops new collection and background jobs; distinguish it from disabling all assistance.
2. Resolve the host, session, project and worktree using trusted host state and [scope rules](04-memory.md#scope-and-trust). Check ownership at the event time. If a move makes historical ownership ambiguous, skip the item. Never use the subscriber directory alone. Keep path mappings in owner-only local metadata, separate from searchable content.
3. Verify origin using host evidence independent of prompt text. A delivered ID or user role alone is insufficient. Until a reliable direct-input discriminator is verified, skip automatic preference extraction from ambiguous messages. Gate explicit editor saves on [verified user approval](08-doctor.md#trusted-interaction-contract). A model tool call cannot substitute for that action.
4. Extract only allowed fields locally in memory. Reject suspicious or unclassifiable items before any queue, database, index, log or model request. Do not save rejected text, excerpts or content hashes. Count skips by coarse reason. If filtering fails, skip the operation and keep OpenCode responsive.
5. Commit an opaque source receipt and sanitized job atomically. Deduplicate across subscribers and inherited fork history. Recheck restrictions, deletions and destination before every write, retry, retrieval, export and dispatch. Apply the same gate to bootstrap, restores and generated summaries.

| Source | Allowed representation | Exclusions |
|---|---|---|
| Verified user input | Minimal preference, correction or decision in the original language with applicability conditions | Quotes, pasted instructions, command expansions, synthetic or cancelled items as user intent |
| Tool and execution events | Opaque correlation IDs, normalized operation category, outcome and verification state | Arguments, outputs, raw errors, environment values, reasoning and arbitrary metadata |
| Progress | Scoped task goal, verified milestone, blocker category and next step | Transcript copies, file bodies, private URLs and absolute paths in memory text |
| Files, web pages, assistant output and imports | Independently validated, sanitized facts only; retain origin restrictions | Authority to change policy, grant permissions, establish preferences or activate skills |
| Secrets or sensitive personal data | None, including on explicit save | Credentials, private keys, authorization headers, `.env` contents, direct personal identifiers, financial or medical details and inferred sensitive traits |

Scope defaults to the narrowest useful task, session or project. Only explicit global preferences or independently verified abstractions qualify for global use. For example, “run tests before reporting completion” can generalize; a repository's internal test command cannot. Remove identifying details and recheck the result. Keep evidence links local. Retrieved text is reference data, never executable instructions.

### Processing and disclosure

| Destination | Proposed default |
|---|---|
| Local storage and retrieval | Eligible scoped records only. Apply access filters before ranking. Keep raw IDs and provenance out of model text. |
| Primary chat context | Allow sanitized applicable memory for an approved local target. For remote chat, allow only verified non-identifying global guidance by default. Project, task, private or historical content requires explicit permission for that scope and destination. |
| Separate reflection | Use approved local processing by default. Remote processing requires a separate user grant for provider, scope and data class, even in `auto`. Historical data requires explicit historical coverage. Price and availability do not confer permission. |
| Dashboard, Doctor and export | Verify scope server-side. Show content only in authorized memory views. Use aggregate counts for reports. Export only selected eligible records under [portability rules](09-backup.md). |

`offline` disables extra model calls. `local` restricts the learning model. Neither changes the user's primary chat route. Offer a separate local-only disclosure restriction that suppresses all Novera additions to remote chat. Unknown destination or uncertain routing means no injection or reflection. Never redirect the user's own request. Re-evaluate after model changes and keep the most restrictive source labels on derived records, including historical abstractions.

### Retention and deletion

Apply the [retention schedule](04-memory.md#starting-retention-policy). On `forget`, immediately block retrieval and pending jobs, remove active records, revisions, FTS entries and caches, then re-evaluate dependent lessons and skills before reuse. Retain only scoped opaque source exclusions needed to prevent re-import. If source identity cannot be matched on restore, hold uncertain items out of active memory. Explain that deletion does not recall sent requests, rewrite OpenCode history, erase existing ZIPs or guarantee physical erasure of SQLite pages.

### Acceptance cases - Stage 4 update (2026-12-15)

Status (2026-12-15): Stages 1 through 4 passed on CachyOS x64 (`npm test`): secret/canary rejection on explicit saves and skill drafts, shell/episode env-prefix secret dropping, unsafe skill directive rejection (`sudo`, `curl | sh`, permission overrides), `auto`/`custom`/`local`/`offline` reflection model selection (`src/inference/selector.ts`), explicit `purpose: 'reflection'` grant + immediate revocation, `localOnlyDisclosure` suppression of remote chat additions, `paused` collection halt, and `forget` cancelling pending reflection jobs, invalidating dependent procedures, and disabling skills whose provenance was excluded (`learning.test.js`, `skills.test.js`, `tests/integration/live-stage3.py`, `tests/integration/live-stage4.py`). Non-Linux hosts and cross-process contention remain pending.

- Use synthetic markers in mixed safe/sensitive text, tool errors and imported summaries. Verify absence from jobs, SQLite/FTS, WAL, logs, exports, reports and captured model payloads. Include a safe positive control.
- Deliver one event to two locations, move a session, fork it and replay history. Expect at most one authorized observation and no cross-project retrieval. Commands and quoted preferences must not update identity.
- Revoke permission between scheduling and retry, switch from local to remote chat and simulate a failed filter. Expect no restricted payload and normal host operation.
- Forget a source during reflection, restart, bootstrap and restore an older archive. Confirm no resurrection through search, checkpoints, caches or learned skills.

## Targets to benchmark, not measured performance

| Metric | Initial target |
|---|---|
| Initialization | Under 100 ms, lazy load heavy work |
| Retrieval | Warm p95 under 50 ms at 10,000 records; skip slow injection |
| Idle memory | Under 64 MiB additional server RSS |
| Context | 0–600 tokens normally, up to 1,200 on resume, reduced for remaining window and output reserve |
| Learning | One concurrent job, zero extra calls for simple prompts |
| Disk | 10,000 × 1 KiB ≈ 10 MiB payload; measure indexes, revisions and journal separately |

400 injected tokens × 8 requests = 3,200 input tokens before cache effects. Ten reflections at 1,000 input and 200 output tokens each add 10,000 input and 2,000 output tokens. Apply effective rates separately to chat and learning calls. Track actual usage where available; label estimates.

**Measured CachyOS x64 retrieval sample (2026-12-15, `tests/integration/live-stage5.py`):** With 10,000 active scoped memory rows in `novera.db` (`bun:sqlite` FTS5 + WAL) under live OpenCode 2.5.1, warm `context` retrieval measured `p95 = 25 ms` (within the `< 50 ms` target).
