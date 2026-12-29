import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { connectLocalControl } from '../node_modules/@lyravein/novera/dist/control/client.js'

// Run from the observer copy in the disposable OpenCode home only.
const home = process.env.HOME
assert.equal(import.meta.dirname, join(home, 'observer'))
assert.equal(process.env.NOVERA_PROJECT, join(home, 'project'))
const dataDir = join(home, '.local/share/novera')
const db = join(dataDir, 'novera.db')
const client = await connectLocalControl({
  directory: process.env.NOVERA_PROJECT,
  serverInfo: JSON.parse(readFileSync(0, 'utf8')),
})
assert.ok(client, 'Production local control connection failed')

async function approve(action, afterPreview) {
  const preview = await client.request('preview', { scopeKind: 'project', ...action })
  assert.ok(preview.ok, action.type + ' preview')
  afterPreview?.()
  const { planId, planHash } = preview.data
  const commit = () => client.request('commit', { planId, planHash })
  const result = await commit()
  assert.ok(result.ok, action.type + ' commit')
  assert.equal((await commit()).ok, false, action.type + ' replay')
  return result.data
}

async function checkMemory(query, present) {
  const result = await client.request('read.search', { scopeKind: 'project', query })
  assert.ok(result.ok, 'Live memory search')
  assert.equal(result.data.items.length, present ? 1 : 0, 'Live memory search count')
  const inDb = readFileSync(db).includes(query)
  const inWal = existsSync(db + '-wal') && readFileSync(db + '-wal').includes(query)
  assert.equal(inDb || inWal, present, 'Live database and WAL bytes')
}

async function checkAdmission(expected) {
  const result = await client.request('read.admission', { scopeKind: 'project' })
  assert.ok(result.ok, 'Live admission read')
  assert.equal(result.data.events.length, expected ? 1 : 0)
  if (expected) {
    const event = result.data.events[0]
    assert.equal(event.items[0].opaqueId, expected.opaqueId)
    assert.equal(event.items[0].kind, 'note')
    for (const marker of [expected.fact, expected.body, 'sessionHash', 'turnId', 'sourceScope', home]) {
      assert.equal(JSON.stringify(result.data).includes(marker), false, 'Only owner-safe labels are allowed')
    }
  }
}

// The pinned PTY host makes no model calls. Seed one sanitized decision in its disposable database.
function seedDecision(item) {
  const connection = new DatabaseSync(db)
  try {
    connection.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE')
    const scope = connection.prepare('SELECT scope FROM memories WHERE fact=?').get(item.fact).scope
    const event = randomUUID()
    connection.prepare(`INSERT INTO admission_events VALUES(?,?,?,?,'first_turn','injected',NULL,2,1,1,30,600,1,'system',?)`)
      .run(event, scope, '0'.repeat(64), randomUUID(), Date.now())
    connection.prepare(`INSERT INTO admission_items VALUES(?,?,?,'memory','injected',0.8,1)`).run(event, scope, item.opaqueId)
    connection.exec('COMMIT')
  } finally { connection.close() }
}

try {
  for (const payload of [{ scopeKind: 'global' }, { scopeKind: 'project', scope: randomUUID() }]) {
    const rejected = await client.request('read.admission', payload)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'invalid')
  }
  const forget = 'synthliveforget'
  const content = 'synthlivecontent'
  const { item } = await approve({ type: 'remember', kind: 'note', body: forget })
  await approve({ type: 'remember', kind: 'note', body: content })
  await checkAdmission()
  seedDecision(item)
  await checkAdmission(item)
  await checkMemory(forget, true)
  await checkMemory(content, true)
  const { backup } = await approve({ type: 'backup.export' })
  const archive = join(dataDir, 'backups', backup.archiveName)
  utimesSync(archive, 1, 1)
  const { forgotten } = await approve({ type: 'forget', fact: item.fact })
  assert.equal(forgotten, true)
  await checkAdmission()
  await checkMemory(forget, false)
  await checkMemory(content, true)
  const { purgedContent } = await approve({ type: 'purge.content', query: content })
  assert.equal(purgedContent.deletedMemories, 1)
  assert.equal(purgedContent.walPending, false)
  await checkMemory(content, false)
  const { purgedArtifacts } = await approve({ type: 'purge.artifacts' }, () => assert.ok(existsSync(archive)))
  assert.equal(purgedArtifacts.count, 1)
  assert.equal(existsSync(archive), false)
} finally {
  client.close()
}
