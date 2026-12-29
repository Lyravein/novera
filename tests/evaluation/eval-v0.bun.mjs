import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { evaluate } from './offline.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setup } from './live-plugin.mjs'
import { fixture, scenarios } from './live-abd-benchmark.mjs'
import { prepareSnapshot } from './opencode-runner.mjs'
import { guide } from './corpus.mjs'

test('real SQLite evaluates 16 frozen cases in both placements and all four arms', async () => {
  const report = await evaluate()
  console.log('NOVERA_EVAL=' + JSON.stringify(report))
  for (const arm of Object.values(report.arms)) assert.equal(arm.cases, 16)
  assert.deepEqual(Object.keys(report.arms), ['A', 'B', 'C', 'D'])
  assert.equal(report.arms.A.rendered + report.arms.C.rendered, 0)
  assert.equal(report.arms.C.evaluated, report.arms.D.rendered)
  assert.equal(report.arms.B.rendered, 16)
  assert.equal(report.arms.B.stale, 2)
  assert.equal(report.arms.D.stale, 0)
  assert.equal(report.injectionPosition.system, report.arms.B.rendered + report.arms.D.rendered)
  assert.equal(report.injectionPosition.user_tail, report.injectionPosition.system)
  assert.equal(report.lexicalTotal, 10)
  assert.ok(report.lexicalHits >= 9)
  assert.equal(report.zeroOverlapMisses, 2)
  assert.equal(report.staleHits, 2)
  assert.equal(report.routineContinuations, 32)
  for (const key of ['privacyLeaks', 'hotPathDbWrites', 'midTurnMutations', 'irrelevantInjections', 'staleAfterInvalidation']) {
    assert.equal(report[key], 0, key)
  }
})

test('isolated context and file restrictions for every live prompt without model calls', async () => {
  const temp = tmpdir()
  for (const scenario of scenarios) for (const arm of ['A', 'B', 'D']) {
    const root = mkdtempSync(join(temp, 'novera-abd-'))
    const { cwd, env } = prepareSnapshot(root, scenario, arm)
    const previous = {}
    const hooks = {}, tools = new Map([['shell', {}], ['task', {}]])
    const registration = { dispose() {} }
    let close
    try {
      for (const key of ['HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'NOVERA_ARM', 'NOVERA_CASE']) {
        previous[key] = process.env[key]
        process.env[key] = env[key]
      }
      close = await setup({ location: { directory: cwd, project: { id: 'harbor' } },
        tool: { transform(cb) {
          cb({ list: () => [...tools.keys()].map(id => ({ id })), remove: id => tools.delete(id), add: tool => tools.set(tool.name, tool) })
          return registration
        } },
        session: { hook(k, cb) { hooks[k] = cb; return registration } } })
      assert.deepEqual([...tools.keys()], ['read'])
      const messages = [{ role: 'user', id: 'one', content: [{ type: 'text', text: scenario.prompt }] }]
      const invoke = () => {
        const system = arm === 'B' ? [{ type: 'text', text: guide }] : []
        hooks.context({ messages, system, tools: { read: {} }, sessionID: 'session', agent: 'novera-eval',
          model: { providerID: '9router', id: fixture.model.slice(8) } })
        return system.map(p => p.text).join('')
      }
      const first = invoke()
      if (arm === 'D') assert.equal(!!first, scenario.cohort !== 'distractor', scenario.id)
      for (const path of scenario.reads ?? []) {
        const result = await tools.get('read').execute({ path })
        assert.equal(result.content, fixture.files[path])
        messages.push({ role: 'tool', content: [] })
        assert.equal(invoke(), first)
      }
      await assert.rejects(tools.get('read').execute({ path: '../other.txt' }))
      const counts = JSON.parse(readFileSync(join(root, 'counts.json'), 'utf8'))
      assert.equal(counts.privacyLeaks + counts.midTurnMutations + counts.irrelevantInjections, 0, scenario.id)
      assert.equal(counts.routineContinuations, scenario.reads?.length ?? 0)
      assert.equal(counts.reads.at(-1).ok, false)
    } finally {
      await close?.()
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
})
