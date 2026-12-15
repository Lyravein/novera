# Engineering roadmap and research

[Session index](START-HERE.md) · Product decisions complete. [Packaged SQLite tests](03-storage.md#packaged-server-tests), [lifecycle probe](02-opencode.md#lifecycle-results--2026-12-15), [TUI/RPC probe](08-doctor.md#pty-results--2026-12-15) and [local registry probe](02-opencode.md#distribution-probe) passed on CachyOS x64. [Privacy defaults](07-inference.md#proposed-privacy-defaults--2026-12-15) and [authorization design](08-doctor.md#authorization-design--2026-12-15) drafted. Stages 1 through 5 ([Slice 1B-1](08-doctor.md#local-owner-only-ipc-adapter-slice-1b-1-2026-12-15), [Slice 1B-2](09-backup.md#slice-1b-2---portable-zip-export-and-restore-2026-12-15), [Stage 1-2 & 5 retrieval](06-context.md#stage-1-live-retrieval-and-capture-2026-12-15), [Stage 3-4 learning & skills](05-learning.md#stage-3-adaptive-learning-2026-12-15)) passed on CachyOS x64 Linux (`npm test`, `npm run eval`). Non-Linux platforms (`linux-arm64`, `darwin`, `win32`, `wsl2`) and host-mediated remote private access remain unverified/locked, and direct prompt attribution remains disabled in 2.5.1.

## Repository boundaries

See the [production architecture](11-architecture.md) for service ownership, transaction rules and the [implementation order](11-architecture.md#implementation-order) within stages 0 and 1, and the [module index](ARCHITECTURE.md) for the current `src/` layout.

```text
novera/
  src/
    server.ts   tui.tsx   rpc.ts
    adapters/opencode/   config/   privacy/   scope/
    identity/   memory/   learning/   skills/   continuity/   jobs/
    retrieval/  inference/  storage/migrations/  ui/  diagnostics/  backup/
  tests/fixtures/   tests/integration/   tests/evaluation/
  docs/
```

One plugin package, not independent services. Keep domain rules independent of OpenCode types. The server owns data access, policy, durable jobs and model selection. TUI consumes filtered RPC results.

## Milestones and exit criteria

| Stage | Deliverable | Evidence required |
|---|---|---|
| Research | Runtime and driver decision, event mapping, privacy policy, distribution feasibility | Separate documented behavior from untested assumptions; record sources and blockers. |
| 0 — Compatibility | Global package, server/TUI/RPC, SQLite and Doctor probes | Clean host needs no Python, SQLite CLI or compiler. Reload does not duplicate listeners. Plugin failure leaves OpenCode usable. |
| 1 — Memory MVP | CRUD, scoped automatic extraction, profile, FTS5, context, TUI, ZIP round trip | Passed on CachyOS x64 Linux local owner-only mode (`npm test`: `privacy.test.js`, `backup.test.js`, `capture.test.js`, `tests/health/run.py`, `tests/integration/live-stage1.py`). Non-Linux platforms and host-mediated remote controls remain pending. |
| 2 — Continuity | Bootstrap, checkpoints, compaction, handoff and model switch | Passed on CachyOS x64 Linux (`npm test`: `continuity.test.js`, `tests/health/run.py`, `tests/integration/live-stage2.py`). Import resumes without double counting; git worktrees stay separate; interrupted tasks and native compaction summaries restore accurately. |
| 3 — Adaptive learning | Reflection, inference modes, retention, conflict resolution, proactive assistance | Passed on CachyOS x64 Linux (`npm test`: `learning.test.js`, `tests/health/run.py`, `tests/integration/live-stage3.py`). Retry does not fabricate evidence; invalid procedures stop surfacing; offline mode stays functional; remote reflection requires explicit grant. |
| 4 — Skill evolution | Creation, validation, augmentation, versioning and rollback | Passed on CachyOS x64 Linux (`npm test`: `skills.test.js`, `tests/health/run.py`, `tests/integration/live-stage4.py`). Duplicate skills rejected, manual skills unchanged, regressions rolled back or disabled, companion guidance revalidated/suspended. |
| 5 — Advanced | Multilingual evaluation, optional Graphify, dashboard trends, platform matrix | Passed on CachyOS x64 Linux (`npm test`, `npm run eval`: `advanced.test.js`, `tests/evaluation/baseline.test.js`, `tests/health/run.py`, `tests/integration/live-stage5.py`). 4/4 multilingual recall vs 0/4 baseline, 0 irrelevant injections, optional Graphify with secret filtering, 10,000-record warm FTS5 `p95 = 25 ms`, `/novera stats` & `report`, and platform matrix (`linux-x64` verified; non-Linux hosts unverified/locked). |

Use repeatable scenarios: temporary vs permanent preferences, clones, concurrent sessions, superseded facts, untrusted instructions in files, unavailable models, stale checkpoints, corrupted archives and skill regressions. Measure retrieval relevance, repeated mistakes, verified reuse and cost per completed task.

## Post-Stage 5 completed (CachyOS x64, OpenCode 2.5.1)

1. **TUI UX & visual surfaces:** `/novera help` interactive picker, `/novera panel` toggle, and OpenTUI + SolidJS slot widgets (`prompt.footer.status`, `home.footer.status`, `sidebar.footer`, `session.panel`, fallback `ctx.ui.router` page) with green/yellow/red health status dots verified in `tests/health/run.py`.
2. **OpenCode Desktop GUI plugin:** `./gui-experimental` bundle (`dist/gui-experimental.cjs`) providing Command Palette + `/novera`, side `Panel` with green/yellow/red health status dot, `SettingsPage`, `ComposerPill`, and fail-closed `sameMachine` main-process IPC bridge verified in `tests/health/ui.test.js` and live in OpenCode Desktop 2.5.1.

## Proposed release roadmap (proposed targets, no fixed dates)

| Version | Codename | Proposed scope and guardrails |
|---|---|---|
| `v0.2.0` | **Insight** | Transparency first: Learning Timeline (chronological episodes, procedures, skill updates, consolidations), Memory Inspector (per-session last-retrieval trace: IDs, scores, tokens, skip reasons; no raw transcripts), Context Preview (dry-run injection preview), tabbed Memory Explorer in Desktop & TUI panels, Advanced `/novera doctor` (`full`, `storage`, `inference`, `skills`, `privacy`, `performance`, `fix`), and `recall` alignment. |
| `v0.3.0` | **Control** | Learning Inbox (approve, reject, or edit candidate procedures and draft skills directly in the panel), Skill Performance effectiveness tracking, and Memory Time Travel (inspect and restore historical `memories` revisions). |
| `v0.4.0` | **Vault & Reach** | Optional ZIP passphrase encryption, full-category backup export (`skills/`, `sessions/`, `statistics/`, `settings.json`), bounded snapshot rotation, and cross-platform verification (`linux-arm64`, `darwin`, `win32`, `wsl2`). |
| `v0.5.0` | **Perception & Multi-Host** | Optional semantic embeddings (100% opt-in via existing BYOK/local endpoints with FTS5 fallback to preserve Decision P and `< 64 MiB` idle RSS), standalone MCP adapter for non-OpenCode coding agents, richer cross-project abstract pattern promotion, and lightweight derived graph visualization from SQLite relations + optional Graphify (no separate graph database). |

### Upstream-gated and deferred

- **Direct prompt attribution / automatic preference learning:** awaiting upstream OpenCode differentiation of direct user prompts from expanded commands and injected context.
- **Host-mediated remote/paired private controls:** awaiting upstream OpenCode caller identity and approval channel.
- **Native cloud/device sync:** deferred in favor of encrypted portable ZIP backups that users can sync via their own tools.

## Design influences, not dependencies

- [Hermes Agent](https://github.com/NousResearch/hermes-agent): closed learning loop and reusable skills.
- [Mem0](https://github.com/mem0ai/mem0): extraction and retrieval; [Letta](https://github.com/letta-ai/letta): editable persistent state.
- [Graphiti](https://github.com/getzep/graphiti): temporal validity without adopting a graph backend.
- [Reflexion](https://arxiv.org/abs/2303.11366): learning from feedback without changing weights.
- [Voyager](https://arxiv.org/abs/2305.16291): skill reuse and evaluation.
- [OpenCode contracts](02-opencode.md) and [SQLite embedded architecture](https://sqlite.org/about.html).
