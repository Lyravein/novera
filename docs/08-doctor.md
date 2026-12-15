# TUI, controls and Novera Doctor

[Session index](START-HERE.md) · Proposed commands, not built-in OpenCode features. Use one `/novera` command with an argument parser, native TUI routes, dialogs and typed RPC. Server validates and paginates all data.

## OpenCode 2.5.1 contract review — 2026-12-15

Sources: official [CLI plugins](https://opencode.ai/docs/build/plugins/cli/) and [RPC](https://opencode.ai/docs/build/plugins/rpc/) guides, [pinned SDK archive](https://registry.npmjs.org/@opencode/plugin/-/plugin-2.5.1.tgz) (`dist/tui/context.d.ts`, `dist/promise/rpc.d.ts`) and the local 2.5.1 service's `/openapi.json`. These are interface findings, not runtime test results.

| Host contract | Novera design |
|---|---|
| Keymap commands support palette entries, `slash.arguments: true` and `run(input?, event?)`. Commands can be dispatched programmatically. | Register one TUI command, not a model prompt template. Parse only known navigation arguments. Open an editor for memory text; keep it out of slash arguments. Keep registration pure; perform requests on activation. |
| `ui.router.register` and `navigate` support Solid JSX plugin pages. Dialogs provide `select`, `prompt`, `confirm` and custom JSX. | Use one dashboard page. Pass view names only in route data. Show the affected scope and action before confirmation. Only `true` continues; cancellation or replacement discards the draft. |
| `Rpc.define`, `ctx.rpc.register` and `context.client.rpc` share a typed contract. Local OpenAPI exposes `POST /api/rpc/{rpcID}/{method}` with a location parameter. | Share schemas between server and TUI. Start with aggregate `status` and `doctorSummary`. Bound page sizes and validate inputs and outputs. Keep SQLite and policy decisions on the server. |
| RPC event payloads are objects. External clients receive events from all locations. | Emit an empty `changed` object, never memory text, IDs or project details. Match event location, coalesce refreshes and fetch an authorized snapshot on open or reconnect. Clear stale views on location change; discard late responses. Unsubscribe and unregister on disposal. |
| `ui.toast.show` supports transient feedback. | Keep notifications generic. Show detailed errors only as sanitized Doctor findings. If RPC is unavailable, show unavailable rather than an empty memory list. |

### Consent and scope boundary

The HTTP client and other plugins can call registered methods. The pinned Promise `RpcCallContext` exposes `signal` and `error`, not a verified user gesture or caller identity. A dialog is useful UX but a caller-provided `confirmed` flag, key event or location does not prove authorization. The reviewed contract does not establish a trusted interactive approval channel.

Resolve the server registration's location, verify session and record ownership against host state and enforce [privacy policy](07-inference.md#proposed-privacy-defaults--2026-12-15) on every call. Location routing alone does not grant access. Limit the initial probe to synthetic aggregate reads. Keep private record views and exports gated on verified access; defer user-attributed writes, disclosure grants, restore, rollback and Doctor repairs until an independent approval mechanism is established. Never infer direct prompt authorship from a TUI command.

### PTY results — 2026-12-15

**PASS** on CachyOS x64, OpenCode 2.5.1. Run `python3 tests/tui/run.py` from the repository root. The runner packs and installs the fixture with npm under a temporary HOME, loads both entrypoints by local package URI and drives a real 120×40 TUI against an isolated loopback service.

- `/novera status` passed `status`; palette selection passed no argument. The JSX marker, toast, text input, Escape cancellation and return to home worked. No session context hook fired during navigation (not a network audit).
- The first read of cold location B failed before its registration completed. After readiness, A returned 11 and B returned 22. Use bounded retries for transient read failures and show unavailable rather than zero. Never fall back to another location.
- The TUI received both locations' empty `changed` events. The fixture refreshed only A, and its revision check rejected a delayed A response after B completed. Events can precede the RPC response. These filters belong to the application.
- Server location reload closed and re-registered both handlers. The second cycle still produced one event per location. Stopping the service yielded `ClientError`. TUI hot disposal and reconnect after restart remain unverified.
- Handler keys observed: `signal`, `error`. The two-project read test demonstrates routing, not access control. No private records or privileged writes tested.

## Authorization design — 2026-12-15

**Proposed release boundary.** Treat ordinary RPC as shared by OpenCode clients. The [PTY result](#pty-results--2026-12-15) establishes routing only. Trust the local host, Novera code and storage owner; this design does not isolate data from code with equivalent filesystem or process access. Do not assume that an attached client is the storage owner.

| Operation | Required authority | Until available |
|---|---|---|
| Open dashboard, read health | Shared RPC, fixed response schema | Return readiness, active version and coarse component health only. Omit activity counts, paths, record existence and user settings. |
| Learn, retrieve, maintain indexes, demote regressed learned skills | Internal lifecycle or scheduler, independently verified scope, origin and current policy | Skip uncertain inputs. Never expose the internal worker as a general RPC method. |
| Browse, search, inspect evidence, view detailed stats | Verified viewer bound to a private response channel, scope and read purpose | Keep private views locked, including previews and result counts. |
| Remember, edit, forget, manually roll back, change settings, export, import, restore, reset or apply a Doctor fix | Verified user approval for one exact operation | Disable execution. Navigation and generic explanations remain available. |
| Enable remote processing | Verified approval to create a revocable policy grant | Keep [privacy defaults](07-inference.md#proposed-privacy-defaults--2026-12-15). A read, save or export never grants model access. |

Server rules apply even when a client skips the UI. Register only safe methods on the shared surface. Return the same unavailable result for unauthorized and unknown records. Keep private content out of route parameters, events, errors and diagnostics. Treat model requests, imported instructions, project config, slash arguments and `confirmed: true` as data, never authority. Configuration may restrict existing permissions but cannot mint grants. An editor save counts as explicit evidence only after verified approval.

### Trusted interaction contract

Prefer a host-mediated interaction that identifies the local owner and binds the response to the initiating view. The reviewed 2.5.1 API does not establish this capability. Keep the adapter unavailable by default. OpenCode 2.5.1 provides no host-mediated path, so Linux uses the [local owner-only IPC adapter](#local-owner-only-ipc-adapter-slice-1b-1-2026-12-15) while remote, paired, and unverified hosts remain locked. A second dialog on the same unverified RPC path does not satisfy it.

1. **Read:** verify the viewer and response channel before looking up private data. Resolve project, worktree, session and record ownership from server state; require separate global access. Recheck on every page and before delivery. Clear private state on close, scope change, disconnect, reload, timeout or revocation. Never broadcast results.
2. **Preview:** after access checks, build the plan on the server from current records and policy. Show the action, scope, selected records, consequences and destination in the trusted view. Bind approval to that plan, viewer, channel, record and policy revisions, and expiry. Bind restore to the reviewed archive contents and mode. A changed selection or destination requires a new preview.
3. **Apply once:** accept approval only from the trusted adapter. Recheck scope, policy and revisions at commit. Consume the approval atomically with the local change or a single durable job. Cancelled, stale, expired or repeated approvals have no effect. After an uncertain outcome, check job status rather than repeating an external action. Never resume an unapproved preview after restart.
4. **Revoke:** for an ongoing disclosure grant, persist purpose (chat or reflection), destination, scope, data classes, historical coverage and duration. Check it again immediately before sending. Revocation blocks queued work and clears affected caches. It cannot recall past disclosures. Exclude grants and pending approvals from backup and restore.

Example: `/novera forget` only opens a view. A verified user may preview deletion of one project record. If the record changes before approval, show a fresh preview. After commit, enforce [forget semantics](07-inference.md#retention-and-deletion) before any further retrieval. Automatic retention runs under its own policy and cannot be directed at arbitrary records by the caller.

### Release checks — pending

- **Verified in Slice 1B-1 and 1B-2 (Linux local owner-only IPC, CachyOS x64):** With the adapter unavailable (non-Linux, `--server` remote, paired clients, or unavailable storage), health works and private controls stay locked (`controls: 'locked'`). Scoped reads, preview/commit edits, expiry, scope switch, record/policy revision drift, channel revocation, concurrent single-use commits, scoped reflection grant isolation/revocation, archive swap rejection, and ZIP export/restore round trip with preserved exclusions/grants passed in `privacy.test.js`, `backup.test.js`, `controls.js`, `backup.js`, and PTY `/novera` tests.
- **Pending for non-Linux platforms and host-mediated remote controls:** Non-Linux host verification (Windows, WSL2, macOS) and host-mediated remote/paired approval remain pending/locked until verified on each target host.

### Local Owner-Only IPC adapter (Slice 1B-1, 2026-12-15)

Because OpenCode 2.5.1 does not expose a host-mediated private RPC channel or caller identity, Slice 1B-1 implements a Linux-only out-of-band adapter ([server.ts](../src/control/server.ts), [client.ts](../src/control/client.ts)) separate from `/api/rpc` and `/api/event`:

- **Transport and permissions:** The server binds a Unix domain socket (`0600`) inside a `0700` owner-only runtime directory (`$XDG_RUNTIME_DIR/novera` or `$XDG_DATA_HOME/novera/run`) and writes an atomic `0600` descriptor bound to server PID, hostname, canonical project directory, and a 256-bit per-instance token (`timingSafeEqual`).
- **Fail-closed client checks:** The TUI client connects only on Linux when `--server` is absent or loopback, `ctx.client.server.info()` reports matching hostname and loopback URLs, `/proc/<pid>` is owned by the current UID, and descriptor/socket `lstat` checks pass. Remote `--server` clients and paired web/mobile clients remain locked (`controls: 'locked'`).
- **Explicit trust boundary:** This blocks all attached/remote HTTP clients and keeps responses point-to-point, while sharing OS-level trust with same-UID local processes that already have access to `novera.db` (`0600`).
- **Verified in `npm test`:** `privacy.test.js` (4 Node tests), `controls.js` (real `bun:sqlite` + Unix socket + secret rejection + disclosure grant isolation/revocation), and real PTY `/novera doctor` (`Novera: DB ready; local-only`), `/novera remember` cancel/confirm + restart persistence, and slash-argument rejection all passed on CachyOS x64.

## Dashboard

| Command after `/novera` | Purpose |
|---|---|
| `No arguments`, `status`, `stats`, `panel` | Overview, learning state, retrieval latency p50/p95, token estimates, unknown outcomes, Graphify status, platform support, 7-day trends, and toggleable TUI/Desktop side panel (`panel`) |
| `memory`, `remember`, `edit`, `recall`, `forget`, `grants` | Search, inspect provenance and relevance, edit, add, delete memories, or manage disclosure grants (`recall` remains proposed, not yet registered in `src/tui.ts`) |
| `reflect`, `learn` | Trigger pending reflection or inspect/invalidate learned procedures (live over local IPC in Stage 3) |
| `skills` | Inspect versions, promote drafts, rollback, disable, or revalidate companion guidance (live over local IPC in Stage 4) |
| `handoff`, `resume` | Capture, resume, and complete worktree-scoped checkpoints (live over local IPC in Stage 2) |
| `settings` | Inference mode (`auto`, `custom`, `local`, `offline`), learning pause, local-only remote chat, and retention cleanup (live over local IPC in Stage 3) |
| `backup`, `backups`, `restore`, `export`, `import` | [Portability](09-backup.md) and historical import (`backup`, `backups`, `export`, `restore`, `import` live over local IPC) |
| `doctor` | Lightweight health report; `report` produces a sanitized aggregate summary without memory text, secrets, or paths (live over local IPC in Stage 5) |
| `help` | Interactive searchable command picker (`ctx.ui.dialog.select` in TUI, `ctx.dialogs.select` in Desktop) grouped by category; works even when private controls are locked or the server is unavailable |

Default notifications are minimal. Optional levels: silent, normal, verbose and debug. Show detailed learning and initial import progress on demand. Include sample counts and unknown outcomes instead of presenting unsupported accuracy percentages.

### UI surfaces (TUI and Desktop GUI) - 2026-12-15

- **TUI visual surfaces (`src/tui.tsx`, `src/ui/help.ts`, `src/ui/panel.tsx`):**
  - `/novera help`: interactive searchable `ctx.ui.dialog.select` command picker grouped by category (Enter runs the selected subcommand; Escape closes), available even when private controls are locked or offline; fallback toast keeps the `Usage: /novera <subcommand>` prefix.
  - Slot tree contributions (`ctx.ui.slot`) and `/novera panel`: `prompt.footer.status`, `home.footer.status`, and `sidebar.footer` render a coarse non-sensitive status badge; `session.panel` and fallback `ctx.ui.router` page render the Novera overview panel. Verified in `tests/health/run.py` on CachyOS x64 OpenCode 2.5.1.
- **OpenCode Desktop GUI (`src/gui.tsx`, `src/gui/*`, `./gui-experimental`):**
  - Packaged as `dist/gui-experimental.cjs` via `@opencode/plugin/gui/vite`, exporting Command Palette + `/novera` slash commands, a `Panel` (`region: "side"`), a `MenuItem` launcher in `session.panel`, a native `SettingsPage`, and a `ComposerPill`.
  - Desktop trust boundary (`src/gui/main.ts`): the Electron `main` process inspects `ctx.serverEndpoints.get(serverId)?.sameMachine` and bridges to Novera's Linux `0600` owner-only Unix socket IPC via Electron IPC (`novera.control`) only when `sameMachine === true` and `/api/info` + `/proc/<pid>` UID + socket `lstat` checks pass. Remote or non-sidecar servers (`sameMachine === false`) remain fail-closed (`locked`). Verified in `tests/health/ui.test.js` and live on CachyOS x64 OpenCode Desktop 2.5.1 (including green/yellow/red health status dot indicators in both Desktop and TUI).

## Diagnostics and consent

Run cheap startup checks for compatibility, storage, migration state and enabled components. No model invocation required. Missing Graphify, Python, SQLite CLI or a local model is not itself an error. Offer optional improvements without interrupting work.

| Health | User experience |
|---|---|
| Healthy | Normal operation |
| Optional | Suggestions only in Doctor |
| Warning | Explain a potential limitation |
| Degraded | Identify the affected feature and active fallback |
| Critical | Protect existing data and offer recovery |

Proposed `/novera doctor` arguments: `full`, `storage`, `inference`, `skills`, `privacy`, `performance`, `fix`, `report`. `fix` previews options and consequences. `report` produces a sanitized summary without conversations, secrets or memory contents.

Users may resolve, defer, dismiss or hide optional recommendations. Allow routine internal cache cleanup, consolidation, index maintenance and queued job recovery. Require consent for dependency installation, OpenCode configuration changes, new provider connections, restore and reset. Dismissing advice must never grant permissions.
