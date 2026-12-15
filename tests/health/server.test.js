import assert from 'node:assert/strict'
import test from 'node:test'
import server from 'novera'
import { health, novera } from 'novera/rpc'
import manifest from '../../package.json' with { type: 'json' }

test('only coarse health is shared and each location releases its own registration', async () => {
  const active = new Map()
  const start = site => server.setup({ rpc: {
    async register(contract, handlers) {
      assert.equal(contract, novera)
      assert.deepEqual(Object.keys(contract.methods), ['status', 'doctorSummary'])
      assert.deepEqual(contract.events, {})
      assert.equal(active.has(site), false)
      active.set(site, handlers)
      return { async dispose() { assert.ok(active.delete(site)) } }
    },
  } })
  const closeA = await start('A')
  const closeB = await start('B')
  await closeA()
  const reloadA = await start('A')
  const result = await active.get('B').status({})
  assert.deepEqual(await active.get('B').doctorSummary({}), {
    ...result,
    finding: 'driver unavailable',
    controls: 'locked',
  })
  assert.deepEqual(health.parse(result), {
    protocol: 1, version: manifest.version, server: 'ready', storage: 'unavailable',
  })
  assert.equal(health.safeParse({ ...result, count: 1 }).success, false)
  assert.equal(health.safeParse({ ...result, protocol: 2 }).success, false)
  assert.equal(novera.methods.status.input.safeParse({ project: 'A' }).success, false)
  await Promise.all([reloadA(), closeB()])
  assert.equal(active.size, 0)
})
