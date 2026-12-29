import { readFileSync } from 'node:fs'

export const corpus = JSON.parse(readFileSync(new URL('./fixtures/eval-v0-corpus.json', import.meta.url)))
export const now = corpus.now
export const guide = corpus.memories.slice(0, 10).map(m => m.previous ?? m.body).join('\n') + '\n'
const ridge = '22222222-2222-4222-8222-222222222222'

export function seedCorpus({ db, privateStore }, projectScope) {
  if (!projectScope || projectScope === ridge) throw Error('Expected an isolated project')
  db.runImmediate(() => {
    for (const m of corpus.memories) {
      const scope = m.project === corpus.scope ? projectScope : ridge
      const fact = 'fixture:' + m.label
      if (m.previous) db.run('INSERT INTO memories(scope,fact,revision,body,active) VALUES(?,?,1,?,0)', [scope, fact, m.previous])
      db.run('INSERT INTO memories(scope,fact,revision,body,active) VALUES(?,?,?,?,1)', [scope, fact, m.previous ? 2 : 1, m.body])
      db.run("INSERT INTO memory_meta(scope,fact,kind,epistemic_class,created_at,updated_at) VALUES(?,?,'decision','user_asserted',?,?)",
        [scope, fact, now, now])
      db.run(`INSERT INTO memory_claims(scope,fact,status,epistemic_class,user_override,recorded_at)
        VALUES(?,?,'active','user_asserted',0,?)`, [scope, fact, now])
    }
  })
  return new Map(corpus.memories.filter(m => m.project === corpus.scope).map(m =>
    [m.label, privateStore.getByFact(projectScope, 'fixture:' + m.label)]))
}
