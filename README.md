<div align="center">

# Novera

**Remember. Learn. Evolve.**

Local-first memory, session continuity, adaptive learning, and skill evolution engine for AI coding agents.

[![npm: @lyravein/novera](https://img.shields.io/npm/v/%40lyravein%2Fnovera?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@lyravein/novera)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square)](LICENSE)
[![TypeScript: ESM](https://img.shields.io/badge/TypeScript-ESM-3178C6?style=flat-square)](package.json)
[![Storage: SQLite + FTS5](https://img.shields.io/badge/Storage-SQLite%20%2B%20FTS5%20(v7)-003B57?style=flat-square)](docs/03-storage.md)
[![Adapter: OpenCode V2](https://img.shields.io/badge/Adapter-OpenCode%20V2%20(2.5.1)-111827?style=flat-square)](docs/02-opencode.md)
[![Linux x64: Verified](https://img.shields.io/badge/Linux%20x64-Verified-16A34A?style=flat-square)](#platform-support)

[Overview](#overview) · [Architecture](#architecture) · [Features](#features) · [Verification](#verification-snapshot) · [Quick Start](#quick-start) · [Commands](#tui-commands) · [Platform Support](#platform-support) · [Docs](#documentation)

</div>

---

## Overview

Novera gives AI coding agents persistent cross-session memory, worktree-isolated session handoffs, adaptive reflection, and safe skill evolution without training model weights or running an external background daemon.

Its host-independent core engine (`src/storage/`, `src/retrieval/`, `src/learning/`, `src/skills/`, `src/continuity/`, `src/privacy/`, `src/backup/`, `src/diagnostics/`, `src/integrations/`) is separated cleanly from the **OpenCode V2** adapter (`src/adapters/opencode/`, `src/server.ts`, `src/tui.tsx`, `src/rpc.ts`) so additional agent hosts can plug into Novera without rewriting domain logic.

## Architecture

```mermaid
flowchart LR
  subgraph Hosts["Host Adapters"]
    OC["OpenCode V2 Adapter (src/adapters/opencode/)"]
    FH["Future Host Adapters (Planned)"]
  end

  subgraph Core["Novera Core Engine"]
    MEM["Memory & Continuity"]
    RET["Retrieval & Ranking"]
    LRN["Adaptive Learning"]
    SKL["Skill Evolution"]
    PRV["Privacy & Approvals"]
    BKP["ZIP Backup"]
  end

  subgraph State["Local State"]
    DB["SQLite + FTS5 (WAL, 0600)"]
    IPC["Owner-Only IPC (Unix Socket / Named Pipe)"]
    GRP["Graphify (Optional, Read-Only)"]
  end

  OC --> Core
  FH -.-> Core
  Core --> DB
  PRV --> IPC
  RET --> GRP
```

| Layer | Paths | Responsibility |
|---|---|---|
| **Core Engine** | `src/storage/`, `src/retrieval/`, `src/learning/`, `src/skills/`, `src/continuity/`, `src/privacy/`, `src/backup/`, `src/diagnostics/`, `src/integrations/` | Host-independent persistence, FTS5 ranking, reflection, skill versioning, approvals, ZIP portability, diagnostics |
| **OpenCode V2 Adapter & UI** | `src/adapters/opencode/`, `src/server.ts`, `src/tui.tsx`, `src/gui.tsx`, `src/rpc.ts`, `src/ui/`, `src/gui/`, `src/control/` | OpenCode lifecycle hooks, skill transform/reload, coarse health RPC, TUI `/novera` dialogs/slots/panel, Desktop GUI (`./gui-experimental`), local `0600` IPC |
| **Tests & Documentation** | `tests/health/`, `tests/integration/`, `tests/evaluation/`, `docs/` | Unit, PTY, upgrade-snapshot, live multi-stage verification, and architecture specs |

See [Module Architecture](docs/ARCHITECTURE.md) and [Production Architecture](docs/11-architecture.md) for full service boundaries.

## Features

| Area | Capabilities (Stages 0-5) |
|---|---|
| **Memory & Storage** | Scoped SQLite + FTS5 (`schema v1-v7`), WAL mode, `0700`/`0600` path permissions, transactional pre-migration snapshots (`v1->v7`..`v6->v7`). |
| **Privacy & Approvals** | Out-of-band Linux `0600` Unix domain socket IPC and Windows named-pipe IPC with 256-bit tokens, single-use preview/commit approvals with TTL & revision drift checks, revocable default-deny outbound disclosure grants, and natural-language secret filtering. |
| **Continuity** | Worktree-isolated handoff checkpoints, native compaction preservation, model-switch budget scaling, `/novera relink` for moved/renamed project folders, and bounded 30-day historical import with cursor resume and fork deduplication. |
| **Adaptive Learning** | Opportunistic idle reflection and retention sweeps across 9 episode categories, single-concurrency leased reflection with deterministic offline fallback, and verified-free model selection (`auto`, `custom`, `local`, `offline`). |
| **Skill Evolution** | Learned skills (`novera-*`) with active + 5 versions and automatic rollback/disable on regression, plus SHA-256 manual-skill companion guidance without altering manual or third-party skills. |
| **Retrieval & Diagnostics** | Bidirectional Indonesian-English query expansion, weighted relevance ranking (`MIN_RELEVANCE_SCORE = 0.22`), optional read-only Graphify integration, `/novera stats` trends, and privacy-sanitized `/novera report`. |

## Verification Snapshot

Measured on CachyOS x64 Linux with OpenCode 2.5.1 (`npm test` and `npm run eval`):

| Metric | Verified Result |
|---|---|
| **Multilingual Recall (`npm run eval`)** | `4/4` with Novera vs `0/4` baseline (`0` irrelevant injections) |
| **Warm FTS5 Latency (10,000 records)** | `p95 = 24 ms` (`< 50 ms` target) |
| **Offline Extra Model Calls** | `0` |
| **Automated Test Suite (`npm test`)** | `46/46` Linux Node unit/eval tests (`47/47` on Windows CI with live named-pipe IPC + `bun:sqlite` smoke test) + `tests/health/run.py` + `live-stage1.py` through `live-stage5.py` passed |

## Quick Start

### Install from npm (Recommended, Auto-Updating)

1. Install Novera once using the pre-release semver range:

   ```bash
   opencode plugin add @lyravein/novera@^0.1.0
   ```

   OpenCode adds `"@lyravein/novera@^0.1.0"` to `"plugins"` in `~/.config/opencode/opencode.json`. Because this uses a range target (`^0.1.0`), OpenCode checks for updates on startup and every 24 hours, installs compatible patch releases (`0.1.x`), and reloads them automatically, keeping the previous version if a new one fails to load.

   We recommend `@^0.1.0` instead of `@latest` during pre-release so breaking `0.2.0` changes never reach you silently without opting in.

   To check or apply updates manually, or remove the plugin:

   ```bash
   opencode plugin check
   opencode plugin update
   opencode plugin remove @lyravein/novera@^0.1.0
   ```

2. Launch `opencode` in any project directory and try:
   - `/novera doctor` to verify server, SQLite, and local control readiness (reports `Novera: DB ready; local-only [target, support]` when healthy, or the exact degraded/locked subsystem and reason without leaking local paths)
   - `/novera remember` to save an explicit memory via preview and confirmation
   - `/novera memory` to search stored project/global memories
   - `/novera stats` to inspect retrieval latency, token estimates, and 7-day trends

   On first run, Novera creates its local SQLite database and runs schema migrations automatically (`$XDG_DATA_HOME/novera` or `~/.local/share/novera` on Linux; `%LOCALAPPDATA%\novera`, falling back to `%USERPROFILE%\AppData\Local\novera`, on Windows). Outbound disclosure to remote models starts denied by default (`local-only` controls).

### Development Install (Local Clone, No Auto-Updates)

For local development from source (bare package names, exact pins, and `file://` paths do **not** auto-update in OpenCode):

1. Clone and build locally:

   ```bash
   git clone https://github.com/Lyravein/novera.git
   cd novera
   npm install
   npm run build
   ```

2. Register the local directory under `"plugins"` in `~/.config/opencode/opencode.json`:

   ```json
   {
     "plugins": [
       "file:///path/to/novera"
     ]
   }
   ```

> [!NOTE]
> Outbound disclosure to remote models is denied by default until explicitly granted via `/novera grants` or `/novera settings`. Novera stores its database separately under `$XDG_DATA_HOME/novera` (or `~/.local/share/novera`) on Linux and `%LOCALAPPDATA%\novera` (fallback `%USERPROFILE%\AppData\Local\novera`) on Windows, so removing the plugin entry from `opencode.json` preserves your local data.

## TUI Commands

| Category | Subcommands after `/novera` | Purpose |
|---|---|---|
| **Overview** | *(none)*, `help`, `status`, `stats`, `panel` | Searchable command picker (`help`), learning state, retrieval latency p50/p95, token estimates, unknown outcomes, Graphify status, platform support, 7-day trends, and side panel (`panel`) |
| **Memory & Privacy** | `memory`, `remember`, `edit`, `forget`, `grants` | Search, inspect provenance/relevance, add, edit, delete memories, or manage outbound disclosure grants |
| **Learning** | `reflect`, `learn` | Trigger pending reflection or inspect and invalidate learned procedures |
| **Skills** | `skills` | Inspect versions, promote drafts, rollback, disable, or revalidate manual-skill companion guidance |
| **Continuity** | `handoff`, `resume`, `relink` | Capture, resume, and complete worktree-scoped checkpoints, or relink memories from moved/renamed folders |
| **Settings** | `settings` | Configure inference mode (`auto`, `custom`, `local`, `offline`), learning pause, local-only remote chat, and retention cleanup |
| **Portability** | `backup`, `backups`, `restore`, `export`, `import` | Portable ZIP backup/restore and bounded 30-day historical import |
| **Diagnostics** | `doctor`, `report` | Lightweight health checks (`doctor`) and sanitized aggregate summary without memory text, secrets, or paths (`report`) |

## Platform Support

| Target | Status | Notes |
|---|---|---|
| `linux-x64` | **Verified** | Tested on CachyOS x64 with OpenCode 2.5.1 (`npm test`, `npm run eval`) |
| `linux-arm64` | Unverified | Designed via POSIX/Unix IPC; host matrix verification pending |
| `win32-x64` | Unverified | `LOCALAPPDATA` storage and named-pipe token IPC implemented; pending end-to-end Windows tester verification (CI runs `windows-latest` build, Node tests, and `bun:sqlite` smoke test) |
| `darwin` (macOS) | Unverified / Locked | Local IPC adapter and SQLite verification pending on macOS |
| `wsl2` | Locked | Cross-boundary IPC and path checks pending validation |
| Remote / Paired Clients | Locked | Host-mediated remote approval is not available in OpenCode 2.5.1 (`controls: 'locked'`) |

## Development

| Script | Purpose |
|---|---|
| `npm run build` | Compile TypeScript (`src/` to `dist/`) |
| `npm test` | Build and run all Node unit/eval tests (`46/46` Linux, `47/47` Windows CI), PTY/upgrade-snapshot suite (`tests/health/run.py`), and live Stages 1-5 |
| `npm run eval` | Build and run the multilingual retrieval vs baseline evaluation harness |
| `npm run test:live` | Build and run `tests/integration/live-stage1.py` through `live-stage5.py` |

## Documentation

| Document | Topic |
|---|---|
| [Session Handoff & Index](docs/START-HERE.md) | Current state, verification summary, and topic index |
| [Module Architecture](docs/ARCHITECTURE.md) | One-line responsibility index for every module under `src/` |
| [Changelog](CHANGELOG.md) | Release history and platform compatibility notes |
| [Release Guide](docs/RELEASING.md) | Versioning policy, tarball verification, and npm publish steps |
| [Product Decisions A-S](docs/01-decisions.md) | Core product defaults, scope, and privacy boundaries |
| [OpenCode Contracts](docs/02-opencode.md) | OpenCode 2.5.1 API findings, lifecycle hooks, and distribution probes |
| [Storage & Runtime](docs/03-storage.md) | SQLite schema (v1-v7), FTS5, permissions, and snapshots |
| [TUI & Doctor](docs/08-doctor.md) | Authorization design, local owner-only IPC, and `/novera` commands |
| [Engineering Roadmap](docs/10-roadmap.md) | Stage 0-5 milestones, evidence, and research influences |
| [Production Architecture](docs/11-architecture.md) | Service ownership, data flows, and transaction rules |

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
