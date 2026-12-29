import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'

const tempRoot = mkdtempSync(join(tmpdir(), 'novera-bun-storage-'))
const projectDir = join(tempRoot, 'project')
mkdirSync(projectDir, { recursive: true })

const prevXdg = process.env.XDG_DATA_HOME
const prevLocalAppData = process.env.LOCALAPPDATA

if (process.platform === 'win32') {
  process.env.LOCALAPPDATA = tempRoot
} else {
  process.env.XDG_DATA_HOME = tempRoot
}

let storage
try {
  storage = await openStorage()
  assert.equal(storage.finding, 'ok', `Expected storage finding ok, got ${storage.finding}`)
  assert.ok(storage.privateStore, 'Expected privateStore')
  assert.ok(storage.backupStore, 'Expected backupStore')
  assert.ok(storage.resolveScope, 'Expected resolveScope')
  assert.ok(storage.skillsRootDir, 'Expected skillsRootDir')

  const scope = storage.resolveScope({ directory: projectDir, project: { id: 'win-smoke', canonical: projectDir } })
  assert.ok(scope?.id, 'Expected resolved project scope')

  const saved = storage.privateStore.remember(scope.id, {
    kind: 'note',
    body: 'Windows bun:sqlite smoke verification memory',
    origin: 'explicit-user',
  })
  assert.ok(saved.fact, 'Expected saved memory fact')

  const listed = storage.privateStore.list(scope.id, { limit: 10, offset: 0 })
  assert.equal(listed.total, 1)
  assert.equal(listed.items[0].opaqueId, saved.opaqueId)
  const store = storage.privateStore
  assert.ok(store.runImmediate(() => store.forget(scope.id, saved.fact)))
  const next = store.runImmediate(() => store.remember(scope.id, { kind: 'note', body: 'Next fixture' }))
  assert.equal(next.id, saved.id)
  assert.match(next.opaqueId, /^m_[0-9a-f]{10}$/)
  assert.notEqual(next.opaqueId, saved.opaqueId)
  assert.equal(store.resolveByOpaqueId(scope.id, saved.opaqueId), undefined)
  assert.deepEqual(store.resolveByOpaqueId(scope.id, next.opaqueId), next)

  // Verify backups directory, skills directory, and pre-restore snapshot work cross-platform
  const backupsDir = storage.backupStore.backupsDir()
  assert.ok(backupsDir.includes('backups'))
  const skillsDir = storage.skillsRootDir()
  assert.ok(skillsDir.includes('skills'))
  const restoreRes = storage.backupStore.applyRestore({ scope: scope.id, mode: 'merge', records: [] })
  assert.ok(restoreRes.snapshotFile.includes('pre-restore'))

  console.log(`PASS: openStorage() bun:sqlite smoke test on ${process.platform}-${process.arch}`)
} finally {
  storage?.close()
  if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevXdg
  if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = prevLocalAppData
  rmSync(tempRoot, { recursive: true, force: true })
}
