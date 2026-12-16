import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import server from '@lyravein/novera'
import { doctor, health, novera } from '@lyravein/novera/rpc'
import { getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import {
  configureOperationalLog,
  logDiagnostic,
  recordLifecycleMarker,
  resetOperationalLogForTests,
} from '../../dist/diagnostics/logger.js'
import manifest from '../../package.json' with { type: 'json' }

test('only coarse health is shared and each location releases its own registration', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'novera-server-test-'))
  const prevXdgData = process.env.XDG_DATA_HOME
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.XDG_DATA_HOME = tempHome
  process.env.LOCALAPPDATA = tempHome
  resetOperationalLogForTests()
  try {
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
  } finally {
    resetOperationalLogForTests()
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdgData
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocalAppData
    rmSync(tempHome, { recursive: true, force: true })
  }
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

test('concurrent setup() calls in one process do not falsely report abnormalExit', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'novera-concurrent-setup-'))
  const dirA = join(tempHome, 'dir-a')
  const dirB = join(tempHome, 'dir-b')
  const dirC = join(tempHome, 'dir-c')
  const logDir = join(tempHome, 'novera', 'logs')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  mkdirSync(dirC, { recursive: true })

  const prevXdgData = process.env.XDG_DATA_HOME
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.XDG_DATA_HOME = tempHome
  process.env.LOCALAPPDATA = tempHome
  resetOperationalLogForTests()

  const handlersBySite = new Map()
  const makeCtx = (site, directory) => ({
    location: { directory },
    rpc: {
      async register(_contract, handlers) {
        handlersBySite.set(site, handlers)
        return { async dispose() { handlersBySite.delete(site) } }
      },
    },
  })

  try {
    // Simulate an already-active module load in the same process before concurrent setup() calls.
    configureOperationalLog({ logDir, version: manifest.version })
    recordLifecycleMarker('startup', { pid: process.pid })

    const [closeA, closeB] = await Promise.all([
      server.setup(makeCtx('A', dirA)),
      server.setup(makeCtx('B', dirB)),
    ])
    const [summaryA, summaryB] = await Promise.all([
      handlersBySite.get('A').doctorSummary({}),
      handlersBySite.get('B').doctorSummary({}),
    ])
    assert.equal(summaryA.abnormalExit, undefined)
    assert.equal(summaryB.abnormalExit, undefined)

    // Simulate another isolated context in the same PID writing a startup marker before setup().
    recordLifecycleMarker('startup', { pid: process.pid })
    const closeC = await server.setup(makeCtx('C', dirC))
    const summaryC = await handlersBySite.get('C').doctorSummary({})
    assert.equal(summaryC.abnormalExit, undefined)

    await Promise.all([closeA(), closeB(), closeC()])
  } finally {
    resetOperationalLogForTests()
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdgData
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocalAppData
    rmSync(tempHome, { recursive: true, force: true })
  }
})
