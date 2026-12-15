import assert from 'node:assert/strict'
import test from 'node:test'
import server from '@lyravein/novera'
import { doctor, health, novera } from '@lyravein/novera/rpc'
import { getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import { logDiagnostic } from '../../dist/diagnostics/logger.js'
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
  const host = getPlatformMatrix()
  assert.deepEqual(await active.get('B').doctorSummary({}), {
    ...result,
    finding: 'driver unavailable',
    controls: 'locked',
    platform: host.currentTarget,
    supportLevel: host.supportLevel,
    controlsReason: 'storage-unavailable',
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

test('doctor schema accepts subsystem failures and logDiagnostic omits sensitive messages', () => {
  const base = {
    protocol: 1,
    version: manifest.version,
    server: 'ready',
    storage: 'ready',
    controls: 'locked',
    platform: 'linux-x64',
    supportLevel: 'verified',
    controlsReason: 'ipc-start-failed',
  }
  assert.equal(doctor.safeParse({ ...base, finding: 'lifecycle unavailable' }).success, true)
  assert.equal(doctor.safeParse({ ...base, finding: 'skills unavailable' }).success, true)

  const originalError = console.error
  const lines = []
  console.error = (...args) => lines.push(args.join(' '))
  try {
    const err = Object.assign(new Error('SECRET_PATH_/home/user/novera.db'), { code: 'EACCES' })
    logDiagnostic('lifecycle', 'attach_failed', err)
  } finally {
    console.error = originalError
  }
  assert.equal(lines.length, 1)
  assert.equal(lines[0], '[novera] lifecycle: attach_failed (EACCES)')
  assert.equal(lines[0].includes('SECRET_PATH'), false)
})
