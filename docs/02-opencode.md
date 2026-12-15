# OpenCode V2 integration

[Session index](START-HERE.md) · OpenCode 2.5.1 on CachyOS x64. SQLite and lifecycle probes passed. Distinguish contract expectations from observations below.

## Active server evidence — 2026-12-15

`opencode service status` reported a local service. `opencode api get /api/info` returned **2.5.1** and the server PID. On Linux x64, `/proc/<pid>/exe` resolved to `/usr/bin/opencode` (CachyOS `opencode 2.5.1-1.1`, x86_64_v3). `readelf -SW` on that executable showed `.bun` and `.bun_builtins`; `strings` identified `Bun v1.4.5 (a7733435c) Linux x64`, `bun:sqlite`, `node:sqlite`, `ENABLE_FTS5`, `fts5` and `bm25`.

This identifies an embedded Bun build on the active server. The [plugin guide](https://opencode.ai/docs/build/plugins/) places the server entry in the server process but does not guarantee either SQLite import. Binary markers do not establish plugin loader behavior or working SQL. Verify both from a packaged server entry using the [storage test plan](03-storage.md#packaged-server-tests). Other distributions may build the same OpenCode version differently.

The [packaged probe](03-storage.md#packaged-server-tests) subsequently verified both imports in the server PID. Plugin listing could return before setup finished; wait for an explicit completion signal.

## Lifecycle mapping — 2026-12-15

Evidence: the active server reported 2.5.1 via `/api/info`. Its `/openapi.json` supplied event names, required fields and payload shapes. The [pinned SDK archive](https://registry.npmjs.org/@opencode/plugin/-/plugin-2.5.1.tgz) supplied `dist/promise/{session,tool,event}.d.ts`. The [V2 server guide](https://opencode.ai/docs/build/plugins/server/) describes behavior. Registration types and schemas do not establish runtime order, coverage or replay.

| Signal | Contract | Proposed Novera action |
|---|---|---|
| `prompt` | Runs before admission. Edits persist. Concurrent submissions can invoke hooks more than once; commands may submit prompts. | Leave input untouched. Do not learn on invocation. |
| `session.inbox.enqueued`, `.delivered`, `.cancelled` | Enqueue includes `item`; delivery and cancellation identify `sessionID` and `inboxID`. | Match by session and inbox ID. Only consider delivered, verified user input for correction extraction. Skip uncertain origin, cancelled items and controls. Verify correspondence with hook `messageID`. |
| `context` | Agent-loop request includes agent, model, system and messages. Edits are request-local and apply to tool continuations. | Resolve scope afresh; add at most one bounded, untrusted reference block per request. Skip on lookup failure. Keep title, generation and compaction separate. |
| `execute.after`, `session.tool.success`, `session.tool.failed` | Hook distinguishes `completed` and `error`. Events include call ID, assistant message ID and `executed`. | Prefer one outcome source. Correlate hook and event IDs before merging. Exclude unexecuted work from positive evidence. Discard raw arguments, output, metadata and errors. |
| `session.execution.started`, `.succeeded`, `.failed`, `.interrupted` | Started and succeeded data contain only `sessionID`; failure adds error, interruption adds reason. | Track execution boundaries per session. Queue reflection on verified outcomes or corrections. Record incomplete progress on interruption. Never count execution success alone as proof of task correctness. |
| `compaction`, `session.compaction.ended`, `.failed` | Setting hook `result` replaces native generation. End data can include summary text. | Stage progress separately; leave `result` unset. Confirm compaction only on completion. Preserve prior checkpoint on failure. |
| `session.model.selected`, `session.agent.selected`, `session.moved`, `session.forked` | Model selection includes previous model; moves carry project/location; forks carry parent ID. | Invalidate retrieval cache and re-resolve scope. Do not recount inherited evidence. |
| `experimental.idle`, `session.idle` | Hook can recur after background work and skips failures, interruptions and control-only work. Idle event lacks required durable coordinates. | Optional scheduling hint only. Never rely on idle for finalization or session closure. |

### Delivery and deduplication

Subscribe with a type allowlist via `ctx.event.subscribe` and abort on cleanup. Treat stream scope as potentially wider than the plugin location. Resolve ownership before processing; `location` is optional on inbox delivery. Drop unresolved observations. Do not collect reasoning, text deltas or raw envelopes.

The inspected inbox, execution and terminal tool events require `id` and `durable.{aggregateID,seq,version}`. Propose a unique host/event ID receipt committed atomically with the queued job. Separately deduplicate evidence by scoped source and independent task. Distinct event IDs can describe the same work. Do not infer gaps from a filtered sequence or assume replay. Reconcile uncertain state with authorized history or skip it.

### Lifecycle results — 2026-12-15

**PASS** on CachyOS x64. Run `python3 tests/lifecycle/run.py` with Python assertions enabled. The [runner](../tests/lifecycle/run.py) packages the [plugin](../tests/lifecycle/server.js), installs SDK 2.5.1 with npm scripts disabled, verifies the isolated service PID/version and serves synthetic streaming responses on loopback. Temporary HOME, repositories and traces are removed on exit.

| Scenario | Observation and consequence |
|---|---|
| Admission | Concurrent sends with one message ID produced two prompt callbacks in one run, one distinct delivery and matching message/inbox IDs. A queued, cancelled item was not delivered. Synthetic resume skipped `prompt`; a command triggered both prompt and delivery. Neither proves human authorship. |
| Scope | Multiple location subscribers received the same delivery ID. After reload, three observers each received one copy. Verify ownership before processing, then deduplicate across instances. Context callbacks could precede delivery notifications. |
| Requests | Both parallel sessions received only their own marker. Model and agent selection and fork events arrived. The switched model handled the next request. Each tested tool continuation and HTTP 503 retry carried one marker. No marker appeared in sampled session context, generation or successful native compaction. |
| Tools | Successful and throwing tools matched call IDs across hooks and terminal events. Both executions succeeded. Policy denial and mid-tool interruption emitted `tool.failed` without `execute.after` by the terminal observation. Both reported `executed:false`, even though the interrupted handler had started. Never infer absence of side effects from this flag. |
| End states | HTTP 400 produced execution failure; explicit interruption produced an interrupted event. The experimental idle hook ran on success, but the initial wait for a session-scoped idle event timed out. Track terminal events instead. Native compaction succeeded with the required headings and failed on injected provider failure. |
| Recovery | After deliberate subscription abort, resubscription saw the next delivery but no replay of the missed one during observation. Message history contained the missing ID. A caught lookup failure skipped injection and execution completed. Location reload during another location's pending request was followed by successful interruption and a fresh turn. |

These tests cover host behavior. They do not establish production origin classification, fork evidence deduplication, checkpoint persistence, full history reconstruction, active-location hot reload, or isolation after an uncaught plugin exception. Test sessions had explicit titles; automatic title generation remains unverified.

### Integration acceptance criteria

Use a disposable packaged plugin, synthetic sessions and a deterministic local model fixture. Record only event names, relative order, opaque correlation labels and counts. Test:

1. Concurrent duplicate admission, cancellation, command and synthetic input: one eligible observation per delivered user item, none for cancelled or synthetic work.
2. Primary call, tool continuation, retry and auxiliary requests: marker appears once per intended request and never in persisted history.
3. Tool completion, error, denial and interruption: compare hook and event IDs, `executed` and missing callbacks; no duplicate evidence.
4. Compaction success/failure, model switch, fork and two simultaneous locations: preserve native summary behavior and prevent cross-scope injection.
5. Reload during observation and stream interruption: verify cleanup, detect missing or repeated delivery and measure whether reconciliation is possible.

## Distribution review — 2026-12-15

Evidence: [plugin management](https://opencode.ai/docs/plugins/), [package layout](https://opencode.ai/docs/build/plugins/), local OpenCode 2.5.1 CLI help and the registry probe below.

- One global entry under `"plugins"` in `opencode.json` loads both parts. Prefer the CLI to editing config. After publication, target `opencode plugin add @lyravein/novera@^0.1.0` (scoped name `@lyravein/novera` verified available on npm on 2026-12-15). `plugin add` accepts npm and Git specs, not local tarballs. Configure local `file://` directories directly for development.
- Recommend `@lyravein/novera@^0.1.0` for auto-updating patch releases (`opencode plugin check`, then `opencode plugin update`). OpenCode distinguishes bare names, exact pins, and `file://` paths (not auto-updated) from ranges and `@latest` (automatic checks at startup and every 24 hours). Test against 2.5.1 before promising these semantics.
- Ship ready-to-load files and declared dependencies, with no install-time compilation. Verify clean resolution without user-installed npm, Bun or SQLite. Cached startup is documented; test local retrieval with registry unavailable and no model. An empty cache still needs a package source. Platform evidence is limited to [CachyOS x64](03-storage.md#packaged-server-tests).
- On first use, initialize [server data](03-storage.md#logical-schema) independently of package and cache directories. Serialize initialization across locations. Before migration, take a consistent snapshot; use transactional, versioned steps. Reject writes on a newer schema. Host fallback to previous code does not undo a database change.
- `opencode plugin remove <configured-spec>` removes global configuration. Retain user data by design; verify removal, restart and reinstall against synthetic records. Check for separate project registrations. Keep explicit erasure separate.

### Distribution probe

**PASS — 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Run `python3 tests/distribution/run.py` with assertions enabled. The [runner](../tests/distribution/run.py) serves three versions and a dependency from a loopback registry in a temporary HOME.

- CLI add resolved the dependency; server and TUI 1.0.0 loaded after a location reload. Early listing can be empty. Check detected 1.1.0 and targeted update loaded both parts. The fixture migrated SQLite schema 1 to 2 transactionally, preserving a synthetic row.
- Intentional 1.2.0 setup failure before database access returned CLI success and listed 1.2.0, but 1.1.0 setup ran again. Doctor should report active version and readiness from the plugin itself. Recovery after a committed migration remains untested.
- Removal and restart left no listed plugin and preserved the database outside package storage. Reinstalling pinned 1.0.0 entered fixture limited mode on schema 2; pinned 1.1.0 reopened it. After stopping the registry, cached 1.1.0 server and TUI started and the integrity and row checks passed.
- Public npm, production dependencies, automatic updates, runtime-free PATH and fully disconnected operation remain untested.

## Proposed package

TypeScript ESM, package name `@lyravein/novera` (plugin ID `novera`). Server entry `.`, terminal entry `./tui`, shared contract `./rpc`, Desktop GUI bundle `./gui-experimental`. Register the package once under global `"plugins"` in `opencode.json`. OpenTUI and SolidJS for TUI slots/panels, plus Vite + SolidJS CommonJS bundle for OpenCode Desktop GUI (see [TUI and Doctor](08-doctor.md#ui-surfaces-tui-and-desktop-gui---2026-12-15) and [Roadmap](10-roadmap.md#post-stage-5-status-and-backlog)).

```text
TUI → typed RPC → server policy and scope checks → domain services → SQLite
OpenCode events/hooks → small observation queue → learning → validated knowledge
Agent request → retrieval and budget → transient context
```

## Documented interface → intended use

| OpenCode interface | Novera responsibility |
|---|---|
| `Plugin.define`, `setup`, cleanup | Initialize lazily, cancel streams and release resources on unload. |
| `ctx.location`, `ctx.session.get`, `ctx.session.context`, `ctx.session.list` | Resolve actual session location and available history. Instance location alone is insufficient. |
| `ctx.session.hook("prompt", …)` | Observe lightweight signals. Admission can retry or fail; do not persist rewritten user input. |
| `ctx.session.hook("context", …)` | Add only relevant data to the outgoing request, including tool continuations. |
| `ctx.session.hook("compaction", …)` | Capture progress separately while retaining native summarization. |
| `ctx.tool.hook("execute.before", …)` and `execute.after` | Observe safe outcome metadata. Validate failure and cancellation coverage. |
| `ctx.event.subscribe` | Consider `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`, `session.compaction.ended`, `session.model.selected`. |
| `ctx.tool.transform`, `ctx.command.transform` | Expose limited agent operations and optional server commands. |
| `ctx.skill.list`, `ctx.skill.transform`, `ctx.skill.reload` | Detect collisions and publish only validated, scoped versions. |
| `ctx.model.list`, `ctx.experimental.generate.text` | Discover models and perform isolated generation. Wrap experimental APIs. |
| `ctx.storage` | Limited durable JSON state, not a search backend. |
| `ctx.rpc.register`, `context.client.rpc`, `context.keymap.layer`, `context.ui.router.register` | Typed dashboard calls and `/novera` argument parsing. |

Do not assume exactly-once events, a reliable session-close hook, complete archived transcripts, or task correctness from execution success. Verify concurrent sessions, forks, reload, event scope and provider changes. Native APIs do not supply learning, trust, ranking, or skill versioning.

Sources: [packages](https://opencode.ai/docs/build/plugins/), [server](https://opencode.ai/docs/build/plugins/server/), [TUI](https://opencode.ai/docs/build/plugins/cli/), [RPC](https://opencode.ai/docs/build/plugins/rpc/), [skills](https://opencode.ai/docs/skills/), [OpenAPI](https://opencode.ai/docs/openapi.json).
## Slice 0A — Package and health

**PASS — 2026-12-15, CachyOS x64, OpenCode and SDK 2.5.1.** Run `npm ci --ignore-scripts` then `npm test` from the repository root. Development checks use Node 26, npm, Python 3, Git, `/tmp/opencode` and the target OpenCode binary in `/usr/bin`. The TUI entrypoint uses OpenCode's runtime bindings; standalone Node import of the TUI requires peers such as Solid and is not the host test.

The [unit test](../tests/health/server.test.js) verifies strict input and output, independent registrations and disposal. The [PTY runner](../tests/health/run.py) installs the built tarball with scripts disabled in a temporary HOME, checks service PID and version, then exercises the real slash command. `/novera status` displayed `Novera 0.1.0: server ready, storage unavailable` before and after location reload. Stopping the server produced `Novera server unavailable`. Storage is intentionally absent in 0A.

The host initialized multiple locations. The observer tracks project setup/cleanup separately and monitors session context across locations. No model context callbacks were observed; this is not a network audit. The packed plugin registers no model hooks and its only RPC returns fixed health fields plus the server package version.

## Authorization and prompt attribution audit (2026-12-15)

Sources: `@opencode/plugin@2.5.1` types (`dist/promise/*.d.ts`, `dist/tui/context.d.ts`), `@opencode/protocol` (`dist/api.js`, `dist/middleware/authorization.js`, `dist/groups/*.js`), `@opencode/schema` (`dist/session-inbox.js`, `dist/session-message.js`), and isolated live probes against OpenCode 2.5.1 on CachyOS x64.

- **Flat HTTP auth and shared RPC:** Server password auth (`service.json`) and `opencode pair` tokens authorize the shared HTTP surface without forwarding caller identity or client kind to handlers (`Authorization` middleware `provides: never`). `RpcCallContext` provides only `signal` and `error`, and RPC events broadcast on `/api/event` across locations.
- **Permission and form endpoints are not private channels:** `ctx.permission.assert` and `ctx.session.form` are session-scoped, broadcast over `/api/event`, and can be answered by any authenticated HTTP client (`POST .../permission/:id/reply`, `POST .../form/:id/reply`) or server plugin (`ctx.permission.reply`, `ctx.session.form.reply`).
- **TUI runtime:** On Linux, the TUI plugin runs inside a separate local Bun process under the user's UID with `node:fs`, `node:net`, and `ctx.client.server.info()` (`pid`, `hostname`, `urls`). `KeyEvent` on TUI commands is also populated for programmatic `ctx.keymap.dispatch`, so key events alone do not prove human gesture.
- **Prompt attribution:** In `ctx.session.hook("prompt")`, `session.inbox.enqueued`, and `GET /api/session/:id/message`, direct TUI prompts, expanded slash-command templates (`/cmd`), `POST /api/session/:id/prompt`, and `POST /api/session/:id/command` produce indistinguishable `type: "user"` payloads (`metadata: undefined`). Only `session.synthetic` is distinguished (`type: "synthetic"`). Automatic preference learning from `type: "user"` messages remains disabled.

## OpenCode Desktop GUI contract review - 2026-12-15

Sources: `@opencode/plugin@2.5.1` (`dist/host.d.ts`, `dist/gui/index.d.ts`, `dist/gui/main.d.ts`, `dist/gui/registries.d.ts`, `dist/gui/context.d.ts`). These are interface findings, not live Desktop runtime test results.

- **Entrypoint resolution:** `Host.Entrypoints.gui` resolves `./gui-experimental` (a prebuilt CommonJS bundle). Its default export runs in each Desktop renderer window, and its `main` export runs in the Electron main process.
- **Available GUI primitives:** Desktop plugins can contribute `Panel` (`region: "side"`), `SettingsPage`, `ComposerPill`, `TitlebarItem`, and `Command` (palette and slash commands) using `ctx.ui.*`.
- **Main-process IPC and locality check:** In Electron `main`, `ctx.serverEndpoints.get("sidecar")?.sameMachine` indicates whether the endpoint is the Desktop app's own local sidecar. Combined with `ctx.provide` / `ctx.main`, this provides a candidate path for fail-closed bridging to Novera's local `0600` owner-only Unix socket IPC while keeping remote servers (`sameMachine === false`) locked.
- **Implementation status:** Implemented in `src/gui.tsx` and `src/gui/*` (bundled to `dist/gui-experimental.cjs` via `@opencode/plugin/gui/vite`), verified in `tests/health/ui.test.js` against a live loopback server and `0600` Unix socket, and verified live on CachyOS x64 OpenCode Desktop 2.5.1 (side panel, local IPC metrics/memories, green/yellow/red status dot, Command Palette, composer pill, and Settings).
