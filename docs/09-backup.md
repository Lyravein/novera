# ZIP backup, export and recovery

[Session index](START-HERE.md) · Portable compressed ZIP is agreed. Exact archive schema, encryption format and rotation defaults remain engineering proposals.

## Proposed archive

```text
novera-backup-YYYY-MM-DD-HHMMSS.zip
  manifest.json          archive version, schema, creation time and scope
  checksums.json         file integrity metadata
  identity/              profile and preferences
  memory/                semantic, episodic, procedural and decision records
  learning/              evidence, lessons and patterns
  skills/                learned content, companion guidance and versions
  projects/              portable identity mapping
  sessions/              structured checkpoints
  statistics/            optional aggregate history
  settings.json          portable non-secret overrides, excluding grants and approvals
```

Read a consistent snapshot. Use JSON/JSONL for portable records and Markdown for skills. Preserve provenance and relationships. Exclude credentials, raw sessions, temporary jobs and rebuildable indexes. ZIP compression alone provides no confidentiality. Evaluate optional passphrase encryption compatible with supported platforms. Plan bounded rotation for automatic local snapshots; incremental backup is advanced scope.

## Restore sequence

1. Validate archive structure, sizes, paths, schema compatibility and checksums before modifying live data. Treat imported content as untrusted.
2. Preview project mapping, duplicate records, conflicting claims, unsupported versions and affected settings. A changed path or matching Git remote does not establish identity.
3. Offer `merge` by default, `selective` for chosen categories, and `replace` with explicit confirmation. Preserve current privacy settings and forgotten-source exclusions.
4. Stage migrations and resolve conflicts. Keep a recoverable prior snapshot. Apply database changes transactionally and coordinate staged skill files. Rebuild FTS5 and revalidate imported skills before activation.
5. Verify counts, references and retrieval scope. Report skipped records. Test interruption, corruption, older versions, identical repeat imports and migration between machines.

## Slice 1B-2 - Portable ZIP export and restore (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented with zero new runtime dependencies or external CLI tools using `node:zlib` and `node:crypto`:

- **ZIP codec ([zip.ts](../src/backup/zip.ts)):** Deterministic store/deflate writer and strict reader enforcing `MAX_ARCHIVE_BYTES` (16 MiB), `MAX_ENTRY_BYTES` (4 MiB), `MAX_ENTRY_COUNT` (128), CRC-32 verification, and rejection of zip-slip paths, symlinks, encrypted entries, duplicates, trailing bytes, and zip bombs.
- **Storage and snapshots ([backup-store.ts](../src/storage/backup-store.ts), [index.ts](../src/storage/index.ts)):** Exports active scoped memories, linked evidence, and project metadata into `0600` `.zip` files inside `0700` `$XDG_DATA_HOME/novera/backups/`. Excludes `disclosure_grants`, `policy_revisions`, and `pending`. Forgetting an explicit memory records a `fact:<id>` exclusion so older backups cannot resurrect it.
- **Archive staging and binding ([archive.ts](../src/backup/archive.ts), [approvals.ts](../src/privacy/approvals.ts)):** Validates allowlisted files (`manifest.json`, `checksums.json`, `projects/projects.json`, `memory/memories.jsonl`, `learning/evidence.jsonl`), verifies per-file SHA-256 checksums, runs `validateMemoryBody` on every record, binds preview/commit to the archive SHA-256 (failing with `stale` if swapped on disk), and creates a `0600` pre-restore `VACUUM INTO` snapshot (`novera.db.pre-restore.<uuid>.db`) before mutating live tables.
- **TUI commands ([backup.ts](../src/ui/backup.ts)):** Supports `/novera backup`, `backups`, `export`, and `restore` (`merge`, `selective`, `replace`) over the local owner-only IPC channel; inline arguments are rejected.
- **Verified in `npm test`:** `backup.test.js` (ZIP round trip + corruption/zip-slip/zip-bomb checks), `backup.js` (archive swap, secret/extra-file/checksum rejection, forget no-resurrection, idempotent merge, and replace preserving exclusions and disclosure grants), and real PTY `/novera backup` + `/novera restore` all passed on CachyOS x64.
