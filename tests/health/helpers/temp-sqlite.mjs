import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function tempSqlite(t, prefix, filename) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const file = join(dir, filename)
  // Node runs after hooks in registration order. Unwind resources in reverse
  // so Windows never has to unlink a database still open in another window.
  const cleanup = []
  const defer = fn => cleanup.push(fn)
  t.after(async () => {
    const failures = []
    for (const release of cleanup.reverse()) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'SQLite fixture teardown failed')
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  function open() {
    const db = new DatabaseSync(file)
    defer(() => db.close())
    return db
  }
  return { dir, file, open, defer }
}
