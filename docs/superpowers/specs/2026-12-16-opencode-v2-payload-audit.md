# OpenCode V2 (2.5.1) Live Payload Audit Report

**Date:** 2026-12-16
**Target SDK / Runtime:** `@opencode/plugin@2.5.1` (`opencode v2.5.1`)
**Harness:** `tests/integration/live-payload-audit.py`
**Purpose:** Verify exact live hook/event shapes, firing order, multi-turn message structures, and `dispose()` behavior as explicit input to `0.1.3-alpha.1b` and `0.1.3-alpha.2`.

---

## 1. Observed Hook and Event Sequence

In a live multi-tool turn (`prompt` -> shell tool call -> failing read tool call -> final assistant stop) followed by shell runs, second prompt, revert, session deletion, location reload, and `SIGTERM` shutdown, the observer plugin recorded this exact sequence:

1. `plugin.setup` (instance 1)
2. `ctx.vcs` (`get`, `branch.list`, `status` probed during `setup`)
3. `hook.prompt` (turn 1)
4. `hook.context` (turn 1 initial model request, `trailingRole: 'user'`)
5. `hook.tool.execute.after` (`tool: 'shell'`, `status: 'completed'`)
6. `hook.context` (turn 1 tool continuation #1, `trailingRole: 'tool'`)
7. `hook.tool.execute.after` (`tool: 'read'`, `status: 'error'`)
8. `hook.context` (turn 1 tool continuation #2, `trailingRole: 'tool'`)
9. `hook.experimental.idle` (turn 1 finished, `background: []`)
10. `event.session.shell.ended` (exit `0`)
11. `event.session.shell.ended` (exit `1`)
12. `hook.prompt` (turn 2)
13. `hook.context` (turn 2 initial model request, `trailingRole: 'user'`)
14. `hook.experimental.idle` (turn 2 finished)
15. `event.session.revert.staged`
16. `event.session.revert.committed`
17. `event.session.deleted`
18. `plugin.dispose` (on `POST /api/location/reload`, prior to new `plugin.setup`)
19. `plugin.setup` (instance 2)
20. `ctx.vcs` (instance 2)
21. `plugin.dispose` (on `SIGTERM` server shutdown, process exited with `143`)

---

## 2. Verified Payload Contracts

### 2.1 `session.hook('prompt')`

- **Observed keys:** `['delivery', 'messageID', 'metadata', 'prompt', 'sessionID']`
- **Field types & values:**
  - `sessionID`: `string`
  - `messageID`: `string` (distinct message ID generated per user prompt turn)
  - `delivery`: `string` (observed `'steer'`)
  - `prompt`: `object` with `{ text: string, files: undefined, agents: undefined, skills: undefined }`
  - `metadata`: `undefined` when not provided by the caller
- **Implication for `alpha.2`:** `event.messageID` uniquely identifies each substantive user prompt turn before `session.hook('context')` executes.

### 2.2 `session.hook('context')`

- **Observed keys:** `['agent', 'messages', 'model', 'options', 'sessionID', 'system', 'tools']`
- **Model shape:** `{ id: string, providerID: string, variant: string }`
- **Initial turn vs continuation turns:**
  - Initial turn: `messages.length === 1`, `messageRoles: ['user']`, `trailingRole: 'user'`.
    - User message keys: `['content', 'id', 'role']`, `contentPartTypes: ['text']`.
  - Tool continuation turns: `messages.length >= 3`, `messageRoles: ['user', 'assistant', 'tool', ...]`, `trailingRole: 'tool'`.
    - Assistant message keys: `['content', 'id', 'role']`, `contentPartTypes: ['tool-call']`.
    - Tool message keys: `['content', 'role']` (`id` is absent on `tool` messages), `contentPartTypes: ['tool-result']`.
- **`system` (`SystemPart`) shape:**
  - Initial turn contained 4 system parts; continuation turn contained 5 system parts (after Novera pushed its reference block).
  - Default parts had keys `['text', 'type']` (`type: 'text'`), except index 2 which had keys `['metadata', 'text', 'type']` with `metadata: { experimental: ... }`.
  - None of the observed `SystemPart` entries had `cache` populated (`hasCache: false`).
- **Implication for `alpha.2`:** Per-turn frozen `<novera-reference>` caching can reliably distinguish a new substantive turn from a routine tool continuation by checking `trailingRole === 'user'` together with the tracked `prompt.messageID` / user message `id` (never expecting `id` on `tool` messages).

### 2.3 `tool.hook('execute.after')`

- **Completed call (`tool: 'shell'`):**
  - Keys: `['agent', 'codemode', 'id', 'info', 'input', 'messageID', 'result', 'sessionID', 'status', 'tool']`
  - `status`: `'completed'`, `codemode`: `boolean` (`false`)
  - `input` keys: `['command']` (`string`)
  - `result` keys: `['output', 'content', 'metadata']` (`output: object`, `content: array`, `metadata: object`)
- **Error call (`tool: 'read'` on nonexistent file):**
  - Keys: `['agent', 'codemode', 'error', 'id', 'info', 'input', 'messageID', 'sessionID', 'status', 'tool']`
  - `status`: `'error'`
  - `error` keys: `['_tag']` (`string`)

### 2.4 `session.shell.ended`

- **Top-level keys:** `['created', 'data', 'durable', 'id', 'location', 'type']`
  - `location`: `{ directory: string }`
- **`data` keys:** `['output', 'sessionID', 'shell']`
- **`data.shell` keys:** `['id', 'status', 'command', 'cwd', 'shell', 'file', 'pid', 'exit', 'metadata', 'time']`
  - Observed for exit `0` and exit `1`: `status: 'exited'`, `exit: 0 | 1` (`number`), `signal: null`, `command: string`.
- **`data.output` keys:** `['output', 'cursor', 'size', 'truncated']`

### 2.5 `ctx.vcs`

- **Domain keys:** `['base', 'branch', 'diff', 'get', 'reload', 'status', 'transform']`
- **`ctx.vcs.get({ location: { directory } })`:**
  - Returned `{ location, data: { branch: {} } }` during `setup()`.
  - Even in an initialized Git repo with a commit, `data.branch.current` and `data.branch.default` were `undefined` (`branchShape: {}`) at `setup()` time.
- **`ctx.vcs.branch.list({ location: { directory } })`:**
  - Returned `{ location, data: ['...'] }` (`count: 1`, `itemType: 'string'`).
- **`ctx.vcs.status({ location: { directory } })`:**
  - Returned `{ location, data: [{ file: string, additions: number, deletions: number, status: string }] }` (`count: 1` for untracked file).
- **Implication for `alpha.2` / `alpha.3`:** Treat `ctx.vcs.get().data.branch.current` as optional and fall back to `ctx.vcs.branch.list()` or omit branch metadata when `data.branch` is empty.

### 2.6 `session.hook('experimental.idle')`

- **Observed keys:** `['background', 'sessionID']`
- **Behavior:** Fires once after all tool continuations complete and the session enters idle (`background` is an `Array`, empty `[]` when no background jobs remain).

### 2.7 `session.deleted` and `session.revert.committed`

- **`session.deleted`:**
  - Top-level keys: `['created', 'data', 'durable', 'id', 'type']`
  - `data` keys: `['sessionID']`
- **`session.revert.committed`:**
  - Top-level keys: `['created', 'data', 'durable', 'id', 'type']`
  - `data` keys: `['sessionID', 'to']` (`to` is a `string` `SessionMessageID`)
- **Critical finding for `alpha.1b`:** Neither `session.deleted` nor `session.revert.committed` (nor `session.revert.staged`) carries a top-level `location` property (`hasLocation: false`). Session lifecycle purge handlers in `src/adapters/opencode/lifecycle.ts` must correlate via `ev.data.sessionID` (using `ownsSession` / tracked session sets) rather than `ev.location`.

### 2.8 Plugin `dispose()` Timing

- **On `POST /api/location/reload`:** `dispose()` fired deterministically before the new plugin instance ran `setup()`.
- **On `SIGTERM` shutdown:** `dispose()` fired before the server exited (`exitCode: 143`).
- **Stream abort note:** Immediately after `ac.abort()` inside `dispose()`, the `for await` subscriber loop had not yet unwound synchronously on the same tick (`streamClosed: false` inline in `dispose()`), confirming that `ac.abort()` must be called before checking stream-death state so shutdown/reload aborts are not misclassified as `event_stream_dead`.
