# Novera — Remember. Learn. Evolve.

**Session handoff · design v0.4 · 2026-12-15** · Package: `@lyravein/novera` · Plugin ID: `novera` · Apache-2.0

Novera is a local-first memory, continuity, learning, and skill-evolution engine whose host-independent core is separated from `src/adapters/opencode/` so future host adapters can reuse the core engine, starting as an OpenCode V2 plugin intended to learn from experience across sessions, agents and models without training model weights. Product decisions A–S are agreed. Stages 1 through 5 ([0A](02-opencode.md#slice-0a--package-and-health), [0B](03-storage.md#slice-0b--storage-and-doctor), [1A](03-storage.md#slice-1a--synthetic-scoped-memory), [1B-1](08-doctor.md#local-owner-only-ipc-adapter-slice-1b-1-2026-12-15), [1B-2](09-backup.md#slice-1b-2---portable-zip-export-and-restore-2026-12-15), [Stage 1-2 & 5 retrieval](06-context.md#stage-1-live-retrieval-and-capture-2026-12-15), [Stage 3-4 learning & skills](05-learning.md#stage-3-adaptive-learning-2026-12-15)) passed on CachyOS x64.

## Resume in a new session

Read [decisions](01-decisions.md) and just the relevant file below. Discuss in Indonesian; write project documentation in English. The previous single-file v0.2 draft predates decisions M–S. This set supersedes it.

**Current state:** Stages 0 through 5 plus TUI (`/novera help`, `/novera panel`, status slots) and OpenCode Desktop GUI (`./gui-experimental`) are complete and verified live on CachyOS x64 Linux (`npm test`, `npm run eval`, and live OpenCode Desktop 2.5.1): schema v7 (`retrieval_metrics`, `v1-to-v7`..`v6-to-v7` snapshots), bidirectional Indonesian-English expansion, weighted relevance ranking with noise suppression, optional read-only Graphify support, 10,000-record warm FTS5 `p95 = 25 ms`, TUI `/novera stats`, `report`, `help`, `panel`, Desktop side panel/settings/composer pill with green/yellow/red status dot, and platform matrix (`linux-x64` verified). Shared RPC remains coarse health only; remote/paired clients and non-Linux hosts (`linux-arm64`, `darwin`, `win32`, `wsl2`) remain locked/unverified; direct prompt attribution remains unsupported in OpenCode 2.5.1 so automatic preference learning stays disabled. **Next:** Build `v0.2.0` (**Insight**): Learning Timeline, Memory Inspector (per-session last-retrieval trace), Context Preview, tabbed Memory Explorer, and Advanced `/novera doctor` sub-arguments (`full`, `storage`, `inference`, `skills`, `privacy`, `performance`, `fix`), alongside cross-platform verification (`macOS`, `Windows/WSL2`, `linux-arm64`) and upstream-gated remote approval/prompt attribution. See [08 TUI and Doctor](08-doctor.md#ui-surfaces-tui-and-desktop-gui---2026-12-15) and [10 Roadmap](10-roadmap.md#proposed-release-roadmap-proposed-targets-no-fixed-dates).

| Focus | Read |
|---|---|
| Product scope, defaults, ownership | [01 Decisions](01-decisions.md) |
| Official API vs proposed behavior | [02 OpenCode contracts](02-opencode.md) |
| Dependencies, schema, platforms | [03 Storage and runtime](03-storage.md) |
| Profile, project isolation, retention | [04 Identity and memory](04-memory.md) |
| Reflection, evolution, skill safety | [05 Learning and skills](05-learning.md) |
| Retrieval, handoff, historical learning | [06 Context and continuity](06-context.md) |
| BYOK, privacy, resource budgets | [07 Inference and privacy](07-inference.md) |
| Dashboard, commands, diagnostics | [08 TUI and Doctor](08-doctor.md) |
| ZIP export, restore and migration | [09 Portability](09-backup.md) |
| Milestones, acceptance criteria, research | [10 Roadmap](10-roadmap.md) |
| Production boundaries, data flows and build order | [11 Architecture](11-architecture.md) |
| Implemented module index | [Module architecture](ARCHITECTURE.md) |
| Versioning and npm publish runbook | [Release guide](RELEASING.md) |

At the end of each session update the relevant document with findings, evidence and unresolved trade-offs. Replace **Next task** here with one concrete handoff. Distinguish decisions from suggestions and measurements from targets.
