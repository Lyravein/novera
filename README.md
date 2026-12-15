# Novera

**Remember. Learn. Evolve.**

Novera is a local-first memory, session continuity, adaptive learning, and skill evolution engine for AI coding agents. Its host-independent core (`src/storage/`, `src/retrieval/`, `src/learning/`, `src/skills/`, `src/continuity/`, `src/privacy/`, `src/backup/`, `src/diagnostics/`, `src/integrations/`) is separated from the **OpenCode V2** adapter (`src/adapters/opencode/`, `src/server.ts`, `src/tui.ts`, `src/rpc.ts`) so additional agent hosts can reuse the core engine without rewriting domain logic.

## Features (Stages 0-5)

- **Scoped SQLite + FTS5 memory:** Versioned SQLite schema (v1-v7) with WAL mode, `0700`/`0600` path permissions, and transactional pre-migration snapshots.
- **Privacy-first local owner-only IPC:** Out-of-band `0600` Unix domain socket control channel with single-use preview/commit approvals, revision drift checks, and revocable outbound disclosure grants.
- **Zero-dependency portable backups:** Pure TypeScript ZIP export, archive validation, and transactional restore with preserved exclusions and grants.
- **Worktree-isolated continuity:** Secret-filtered handoff checkpoints, compaction staging, and bounded 30-day historical session import with cursor persistence and fork deduplication.
- **Adaptive learning and reflection:** Failure-to-recovery episode capture, single-concurrency leased reflection with deterministic offline fallback, verified-free model selection (`auto`, `custom`, `local`, `offline`), and retention sweeps.
- **Safe skill evolution:** Learned skill versioning (active + 5 versions) with automatic rollback/disable, plus manual-skill SHA-256 companion guidance without modifying manual or third-party skills.
- **Bilingual retrieval and diagnostics:** Bidirectional Indonesian-English query expansion, weighted relevance ranking with noise cutoff, optional read-only Graphify integration, and `/novera stats` / sanitized `/novera report`.

## TUI `/novera` Commands

| Command after `/novera` | Purpose |
|---|---|
| No arguments, `status`, `stats` | Overview, learning state, retrieval latency p50/p95, token estimates, unknown outcomes, Graphify status, platform support, and 7-day trends |
| `memory`, `remember`, `edit`, `recall`, `forget`, `grants` | Search, inspect provenance and relevance, edit, add, delete memories, or manage disclosure grants |
| `reflect`, `learn` | Trigger pending reflection or inspect/invalidate learned procedures |
| `skills` | Inspect versions, promote drafts, rollback, disable, or revalidate companion guidance |
| `handoff`, `resume` | Capture, resume, and complete worktree-scoped checkpoints |
| `settings` | Configure inference mode (`auto`, `custom`, `local`, `offline`), learning pause, local-only remote chat, and retention cleanup |
| `backup`, `backups`, `restore`, `export`, `import` | Portable ZIP backup/restore and bounded historical import |
| `doctor`, `report` | Lightweight health report (`doctor`) and sanitized aggregate summary without memory text, secrets, or paths (`report`) |

## Platform Support Status

- **`linux-x64`:** Verified on CachyOS x64 with OpenCode 2.5.1 (`npm test`, `npm run eval`).
- **`linux-arm64`, `darwin`, `win32`, `wsl2`:** Unverified; private controls remain locked on non-Linux hosts.
- **Remote / paired clients:** Host-mediated remote approval is not yet available in OpenCode 2.5.1, so remote and paired clients remain locked (`controls: 'locked'`).

## Development and Verification

```bash
npm install
npm run build
npm test
npm run eval
npm run test:live
```

## Documentation

- [Session handoff and index](docs/START-HERE.md)
- [Module architecture](docs/ARCHITECTURE.md)
- [Product decisions A-S](docs/01-decisions.md)
- [Engineering roadmap](docs/10-roadmap.md)
- [Production architecture](docs/11-architecture.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
