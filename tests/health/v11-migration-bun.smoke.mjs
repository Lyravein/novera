import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { openStorage } from '../../dist/storage/index.js'
import { MIGRATIONS } from '../../dist/storage/schema.js'

const root = mkdtempSync(join(tmpdir(), 'novera-v11-bun-'))
const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
const previous = process.env[key]
process.env[key] = root
const dir = join(root, 'novera')
const path = join(dir, 'novera.db')
const scope = '11111111-1111-4111-8111-111111111111'
let old, storage, snapshot

try {
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
  old = new Database(path)
  old.exec('PRAGMA application_id=0x4e4f5641; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  for (const [index, sql] of MIGRATIONS.slice(0, 10).entries()) {
    old.exec(sql)
    old.run('INSERT INTO novera_migrations VALUES(?,1000)', [index + 1])
  }
  old.exec('PRAGMA user_version=10')
  old.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(1,?,'runner',1,'runner: vitest',1)").run(scope)
  old.prepare("INSERT INTO memories(id,scope,fact,revision,body,active) VALUES(2,?,'mem:u1',1,'Prefer concise diffs',1)").run(scope)
  old.prepare("INSERT INTO observations(scope,source,task) VALUES(?,'src-1','task-1')").run(scope)
  old.prepare('INSERT INTO evidence(scope,source,memory) VALUES(?,?,1)').run(scope, 'src-1')
  old.prepare("INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'runner','fact','verified-project',0,0)").run(scope)
  old.prepare("INSERT INTO memory_meta(scope,fact,kind,origin,created_at,updated_at) VALUES(?,'mem:u1','note','explicit-user',1000,1000)").run(scope)
  old.prepare(`INSERT INTO checkpoints(
    id,scope,worktree,session_id,revision,status,goal,current_state,completed_work,decisions,
    blockers,open_tasks,next_steps,memory_refs,model_id,resumed,created_at,updated_at
  ) VALUES('cp-1',?,'/tmp/wt','s-1',1,'open','Carry v11 goal','State','[]','[]','[]','[]','[]','[]',NULL,0,1000,1000)`).run(scope)
  old.close()
  old = undefined

  storage = await openStorage()
  assert.equal(storage.finding, 'ok')
  const copies = readdirSync(dir).filter((name) => name.startsWith('novera.db.v10.') && name.endsWith('.db'))
  assert.equal(copies.length, 1)
  snapshot = new Database(join(dir, copies[0]), { readonly: true })
  for (const [db, version] of [[snapshot, 10], [storage.db, 11]]) {
    assert.equal(db.query('PRAGMA user_version').get().user_version, version)
    assert.equal(db.query('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), [])
    assert.equal(db.query('SELECT source FROM evidence').get().source, 'src-1')
    assert.equal(db.query("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH 'vitest'").get().n, 1)
  }
  assert.equal(storage.db.query("SELECT status FROM memory_claims WHERE scope=? AND fact='runner'").get(scope).status, 'suspect')
  assert.equal(storage.db.query("SELECT status, epistemic_class FROM memory_claims WHERE scope=? AND fact='mem:u1'").get(scope).status, 'active')
  assert.equal(storage.db.query("SELECT epistemic_class FROM memory_meta WHERE scope=? AND fact='mem:u1'").get(scope).epistemic_class, 'user_asserted')
  assert.equal(storage.db.query("SELECT count(*) AS n FROM checkpoints_fts WHERE checkpoints_fts MATCH 'carry'").get().n, 1)
  storage.db.run("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?, 'i1','intention','user_asserted',1,1)", [scope])
  storage.db.run("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?, 'p1','pending_correction','agent_inferred',1,1)", [scope])
} finally {
  snapshot?.close()
  storage?.close()
  old?.close()
  if (previous === undefined) delete process.env[key]
  else process.env[key] = previous
  rmSync(root, { recursive: true, force: true })
}
