# Changelog

All notable changes to `@lyravein/novera` are documented in this file.

## [0.1.2] - 2026-12-15

### Added
- **Windows (`win32-x64`) support (unverified pending tester confirmation)**:
  - Cross-platform data directory resolution in `src/storage/fs-guard.ts` using `LOCALAPPDATA`, falling back to `USERPROFILE\AppData\Local` (skipping roaming `APPDATA`) on Windows while keeping `XDG_DATA_HOME` and `HOME` behavior unchanged on Linux.
  - Owner-only local control IPC on Windows over named pipes (`\\.\pipe\novera-<channelId>`) with per-instance 256-bit random tokens, timing-safe comparison, descriptor storage under `%LOCALAPPDATA%\novera\run`, and fail-closed client verification.
  - Desktop GUI main-process bridge (`src/gui/main.ts`) support for Windows named-pipe control channels alongside Linux Unix domain sockets.
  - Enriched `doctorSummary` RPC (`platform`, `supportLevel`, `controlsReason`) and `/novera doctor` fallback formatting so diagnostics stay usable even when storage or local IPC is locked, without exposing local filesystem paths.
  - Cross-platform unit tests (`tests/health/windows.test.js`), a Bun `openStorage()` smoke test (`tests/health/storage-bun.smoke.mjs`), and a `windows-latest` GitHub Actions CI job.

### Changed
- Moved `win32-x64` in the platform matrix from `locked` to `unverified` pending end-to-end confirmation on a Windows host.
- Skipped directory `fsyncSync` on Windows (`syncDirectorySafe`) where opening directory handles throws `EISDIR`/`EPERM`, while keeping POSIX directory sync intact on Linux.
- Unified symlink/reparse-point and owner-permission checks across storage, backup archives, skill publishing, and control IPC via `src/storage/fs-guard.ts`.

### Notes
- Linux `0700`/`0600`, UID, and `/proc/<pid>` ownership checks are completely unchanged.
- On Windows, `/proc/<pid>` UID inspection is unavailable; client verification checks server PID liveness (`process.kill(pid, 0)`), relies on the per-user profile ACL protecting the descriptor directory, and enforces the 256-bit random token.

## [0.1.1] - 2026-12-15

### Fixed
- Hardened possessive secret filtering and natural-language validation for learned skills.
- Improved test temporary directory isolation and added GitHub Actions CI verification.

## [0.1.0] - 2026-12-14

### Added
- Initial public pre-release of `@lyravein/novera` for OpenCode V2 (`2.5.1`).
- Local-first SQLite + FTS5 storage (schema v1-v7, WAL mode, pre-migration snapshots), worktree-isolated session continuity, adaptive reflection, skill evolution, portable ZIP backups, TUI `/novera` commands, and experimental Desktop GUI.
- Verified on `linux-x64` (CachyOS x64) with owner-only `0700`/`0600` Unix domain socket IPC.
