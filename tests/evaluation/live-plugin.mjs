import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createTurnRetriever } from '../../dist/retrieval/turn-cache.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { latestUserObjective, NOVERA_REF_OPEN } from '../../dist/retrieval/query.js'
import { seedCorpus, corpus, guide, now } from './corpus.mjs'
import { fixture } from './live-abd-benchmark.mjs'

// This module is loaded only by the standalone host in a disposable home.
export async function setup(ctx) {
  const { HOME: home, NOVERA_ARM: arm, NOVERA_CASE: id } = process.env
  const project = join(home, 'project')
  const scenario = fixture.scenarios.find(s => s.id === id)
  if (ctx.location.directory !== project || !scenario || !['A', 'B', 'D'].includes(arm) ||
      process.env.XDG_DATA_HOME !== join(home, 'data') || process.env.LOCALAPPDATA !== join(home, 'data') || !/[/\\]novera-abd-[a-zA-Z0-9]+$/.test(home)) {
    throw Error('Expected disposable evaluation root')
  }
  const state = { steps: 0, routineContinuations: 0, midTurnMutations: 0, irrelevantInjections: 0,
    privacyLeaks: 0, overhead: 0, reads: [], valid: true }
  const save = () => writeFileSync(join(home, 'counts.json'), JSON.stringify(state), { mode: 0o600 })
  const reject = () => { state.valid = false; save(); throw Error('Unverified evaluation context') }
  let storage, scope, turns, first, expected
  if (arm === 'D') {
    storage = await openStorage()
    scope = storage.resolveScope?.(ctx.location)?.id
    if (!scope) reject()
    expected = seedCorpus(storage, scope).get(id)
    storage.grants.create({ scope, purpose: 'chat', destination: fixture.model, dataClasses: ['project-fact'], historical: false }, now)
    const deps = { ...storage, traceBuffer: createAdmissionTraceBuffer(storage.admission), surfacePolicy: { memory: true, checkpoint: true } }
    turns = createTurnRetriever(deps, createContextRetriever(deps).retrieveForChat)
    storage.db.exec('PRAGMA query_only=ON')
  }
  const tools = await ctx.tool.transform(editor => {
    for (const tool of editor.list()) editor.remove(tool.id)
    editor.add({ name: 'read', description: 'Read a project file by relative path.',
      input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      async execute({ path }) {
        const name = Object.keys(fixture.files).find(n => typeof path === 'string' && resolve(project, path) === join(project, n))
        state.reads.push({ file: name ? Object.keys(fixture.files).indexOf(name) : -1, ok: !!name, step: state.steps })
        save()
        if (!name) throw Error('No such fixture file')
        return { content: readFileSync(join(project, name), 'utf8') }
      } })
  })
  const title = await ctx.session.hook('title', event => { event.result = 'Synthetic evaluation' })
  const context = await ctx.session.hook('context', event => {
    const user = latestUserObjective(event.messages)
    if (event.agent !== 'novera-eval' || event.model.providerID + '/' + event.model.id !== fixture.model ||
        user.text !== scenario.prompt || ++state.steps > fixture.maxSteps || Object.keys(event.tools).join() !== 'read') reject()
    const system = event.system.map(part => part.text ?? '').join('\n')
    if (system.includes(NOVERA_REF_OPEN) || (arm === 'B') !== system.includes(guide.trim())) reject()
    let block = ''
    if (arm === 'D') {
      block = turns.retrieveForTurn({ worktree: project, projectScope: scope, sessionId: event.sessionID,
        queryText: user.text, userMessageId: user.id, trailingRole: event.messages.at(-1)?.role,
        destination: fixture.model, isApprovedLocal: false, nowMs: now }) ?? ''
      if (corpus.forbidden.some(marker => block.includes(marker))) { state.privacyLeaks++; reject() }
      if (block && (!expected || !block.includes(expected.body) || (block.match(/m_[a-f0-9]{10}/g) ?? []).length !== 1)) {
        state.irrelevantInjections++
      }
      if (block) event.system.push({ type: 'text', text: block })
    }
    if (arm === 'B') block = guide
    state.overhead += Math.ceil(block.length / 4)
    if (first === undefined) first = block
    else if (event.messages.at(-1)?.role === 'tool') {
      state.routineContinuations++
      if (first !== block) state.midTurnMutations++
    }
    save()
  })
  return async () => {
    try { await Promise.all([tools.dispose(), title.dispose(), context.dispose()]) }
    finally { storage?.close() }
  }
}
