import { Plugin } from '@opencode/plugin'
import { appendFileSync, writeFileSync, readFileSync, copyFileSync, chmodSync } from 'node:fs'
import assert from 'node:assert/strict'

const root = process.env.NOVERA_TEST_ROOT
const log = data => appendFileSync(`${root}/events`, JSON.stringify({pid:process.pid, ...data})+'\n')
const now = () => performance.now()
const scalar = (db, sql) => Object.values(db.prepare(sql).get())[0]
const insert = id => `INSERT INTO memory VALUES(${id},'synthetic'); INSERT INTO idx(rowid,body) VALUES(${id},'synthetic');`
function verify(db) {
  assert.equal(scalar(db,'PRAGMA integrity_check'),'ok')
  db.exec("INSERT INTO idx(idx) VALUES('integrity-check')")
  assert.equal(scalar(db,'SELECT count(*) FROM memory'),1003)
  assert.equal(scalar(db,'SELECT count(*) FROM idx JOIN memory ON idx.rowid=memory.id AND idx.body=memory.body'),1003)
  assert.equal(scalar(db,"SELECT count(*) FROM idx WHERE idx MATCH 'synthetic'"),1001)
  assert.equal(scalar(db,"SELECT group_concat(id) FROM (SELECT id FROM memory WHERE id>1002 ORDER BY id)"),'1003')
}

async function test(name, phase, handles) {
  const start = now()
  const mod = await import(name)
  const Driver = mod.DatabaseSync ?? mod.Database
  const result = {name,phase,importMs:now()-start}
  const file = `${root}/${name}.db`
  function open(path=file, ro=false) {
    const db = new Driver(path, name==='bun:sqlite' ? {readonly:ro, create:!ro} : {readOnly:ro})
    handles.push(db)
    db.exec('PRAGMA busy_timeout=10')
    return db
  }
  const a = open()
  result.version = scalar(a,'SELECT sqlite_version()')
  if (phase==='initial') result.options = a.prepare('PRAGMA compile_options').all().map(x=>x.compile_options)
  assert.equal(scalar(a,'PRAGMA journal_mode=WAL'),'wal')
  result.openMs = now()-start
  if (phase==='initial') {
    a.exec(`CREATE TABLE memory(id INTEGER PRIMARY KEY, body TEXT); CREATE VIRTUAL TABLE idx USING fts5(body);
      BEGIN; INSERT INTO memory VALUES(1,'needle needle needle'),(2,'needle filler filler');
      INSERT INTO idx(rowid,body) SELECT id,body FROM memory;
      WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<1002) INSERT INTO memory SELECT i,'synthetic' FROM n;
      INSERT INTO idx(rowid,body) SELECT id,body FROM memory WHERE id>2; COMMIT;
      BEGIN; ${insert(9999)} ROLLBACK;`)
    const b=open(), reader=open(file,true)
    a.exec('BEGIN IMMEDIATE;'+insert(1004))
    assert.equal(scalar(reader,'SELECT count(*) FROM memory'),1002)
    const t=now()
    assert.throws(()=>b.exec('BEGIN IMMEDIATE'), /locked|busy/i)
    result.busyMs=now()-t
    a.exec('ROLLBACK')
    b.exec('BEGIN IMMEDIATE;'+insert(1003)+'COMMIT')
    assert.equal(scalar(reader,'SELECT count(*) FROM memory'),1003)
    assert.throws(()=>reader.exec('DELETE FROM memory'),/read.only|readonly/i)
    a.exec('BEGIN IMMEDIATE;'+insert(1005))
    const s=now()
    b.exec(`VACUUM INTO '${file.replaceAll("'","''")}.snapshot'`)
    result.snapshotMs=now()-s
    a.exec('ROLLBACK')
    copyFileSync(file+'.snapshot',file+'.restore')
    verify(open(file+'.restore'))
    const bad=file+'.bad'
    writeFileSync(bad,'invalid sqlite fixture')
    assert.throws(()=>scalar(open(bad),'PRAGMA integrity_check'),/not a database|encrypted/i)
    assert.equal(readFileSync(bad,'utf8'),'invalid sqlite fixture')
    const denied=file+'.denied'
    copyFileSync(file+'.snapshot',denied)
    const original=readFileSync(denied)
    chmodSync(denied,0)
    try { assert.throws(()=>scalar(open(denied),'PRAGMA integrity_check'),/unable to open|permission denied/i) }
    finally { chmodSync(denied,0o600) }
    assert.deepEqual(readFileSync(denied),original)
    await assert.rejects(import('novera-missing-driver-fixture'),/not find|not resolve/i)
  }
  verify(a)
  const query=a.prepare("SELECT rowid FROM idx WHERE idx MATCH 'needle' ORDER BY bm25(idx)")
  assert.deepEqual(query.all().map(x=>x.rowid),[1,2])
  const times=[]
  for(let i=0;i<200;i++) {
    const t=now(); query.all(); times.push(now()-t)
  }
  result.searchP95Ms=times.sort((a,b)=>a-b)[189]
  if(phase==='reload') {
    a.exec(`PRAGMA cache_size=5; BEGIN IMMEDIATE; ${insert(1006)}
      WITH RECURSIVE n(i) AS (VALUES(2000) UNION ALL SELECT i+1 FROM n WHERE i<2500)
      INSERT INTO memory SELECT i,hex(zeroblob(2048)) FROM n;`)
    assert.equal(scalar(a,'SELECT count(*) FROM memory'),1505)
  }
  log(result)
}

export default Plugin.define({id:'novera-runtime-probe',async setup(ctx){
  if(!root) return
  const phase=readFileSync(root+'/phase','utf8')
  const handles=[]
  const listener=()=>log({listener:phase})
  process.on('novera-probe',listener)
  process.emit('novera-probe')
  log({phase,version:ctx.app.version,bun:process.versions.bun,arch:process.arch,os:process.platform})
  for(const name of ['bun:sqlite','node:sqlite']) {
    try { await test(name,phase,handles) }
    catch(e){ log({phase,name,error:String(e),stack:e.stack?.slice(0,450)}) }
  }
  log({done:phase})
  return ()=>{ process.off('novera-probe',listener); for(const h of handles.reverse()) h.close(); log({closed:phase}) }
}})
