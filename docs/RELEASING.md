# Releasing `@lyravein/novera`

This guide covers versioning, packaging verification, and manual npm publishing for `@lyravein/novera`.

## Package & Scope

- **npm package:** `@lyravein/novera` (`publishConfig.access = "public"`)
- **OpenCode plugin ID:** `novera` (registers `/novera`, RPC namespace `novera`, and `./gui-experimental`)
- **Recommended user install:** `opencode plugin add @lyravein/novera@^0.1.0`

## Versioning Policy

- **Patch releases (`0.1.x`) flow automatically:** Users who install `@lyravein/novera@^0.1.0` receive `0.1.x` patch updates automatically when OpenCode checks on startup and every 24 hours. OpenCode keeps the previous version if a new version fails to load.
- **Minor bumps (`0.2.0`, `0.3.0`, ...) are deliberate gates:** Because `@^0.1.0` does not cross `0.2.0`, breaking or major pre-release changes never reach users silently. Users opt into a new minor line explicitly with `opencode plugin add @lyravein/novera@^0.2.0`.
- **Schema migrations must stay backward-safe:** Patch updates arrive without user action. Every SQLite migration in `src/storage/schema.ts` and `src/storage/index.ts` must remain additive, transactional, and protected by pre-migration snapshots.

## Release Checklist

1. **Authenticate locally (never commit or share tokens):**

   ```bash
   npm whoami
   ```

   If not logged in, run `npm login` locally as `lyravein`.

2. **Bump the version cleanly:**

   ```bash
   npm version patch --no-git-tag-version
   ```

   Use `minor` only when intentionally opening a new pre-release range (such as `0.2.0`).

3. **Run the full verification suite:**

   ```bash
   npm test
   npm run eval
   ```

4. **Inspect the tarball before publishing:**

   ```bash
   npm pack --dry-run
   ```

   Confirm the archive is named `lyravein-novera-<version>.tgz` and contains only:
   - `dist/` (`.`, `./tui`, `./rpc`, `./gui-experimental` targets)
   - `package.json`
   - `README.md`
   - `LICENSE`

   Confirm it contains **no** `src/`, `tests/`, `docs/`, `.db` files, or credentials.

5. **Publish manually to npm:**

   ```bash
   npm publish --access public
   ```

6. **Verify with a clean OpenCode install:**

   ```bash
   opencode plugin add @lyravein/novera@^0.1.0
   opencode plugin check
   ```

   Launch `opencode` in a project directory and run `/novera doctor` to confirm `DB ready; local-only`.
