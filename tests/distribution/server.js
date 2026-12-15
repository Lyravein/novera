import value from 'DEPENDENCY'
import { appendFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
const version='VERSION'
export default {id:'novera.lab',async setup(){
  const root=process.env.NOVERA_LAB
  if(!root || value!==42)throw Error('fixture only')
  const log=msg=>appendFileSync(root+'/events',`${version} ${msg}\n`)
  if(version==='1.2.0'){log('failed');throw Error('intentional setup failure')}
  const db=new Database(root+'/memory.db')
  try {
    db.exec('BEGIN IMMEDIATE')
    const schema=db.query('PRAGMA user_version').get().user_version
    const target=version==='1.0.0'?1:2
    if(schema>target){db.exec('ROLLBACK');log('limited');return}
    if(!schema)db.exec('CREATE TABLE memory(body TEXT); PRAGMA user_version=1')
    if(schema<2 && target===2)db.exec('ALTER TABLE memory ADD COLUMN verified INTEGER DEFAULT 0; PRAGMA user_version=2')
    db.exec('COMMIT');log('ready')
  } finally {db.close()}
}}
