import assert from 'node:assert/strict'
import test from 'node:test'
import { attachLifecycleHooks } from '../../dist/adapters/opencode/lifecycle.js'
import { formatDoctorSummary, getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import { doctor } from '../../dist/rpc.js'
import { openStorage } from '../../dist/storage/index.js'

test('attachLifecycleHooks marks event stream dead on async stream failure and Doctor formats it', async () => {
  const scope = { id: '11111111-1111-4111-8111-111111111111', hostProjectId: 'p1', canonicalRoot: '/tmp', directory: '/tmp' }
  const noopReg = async () => ({ async dispose() {} })
  const errors = []
  const handle = await attachLifecycleHooks({
    ctx: {
      session: { hook: noopReg, get: async () => undefined },
      tool: { hook: noopReg },
      provider: { get: async () => undefined },
      event: {
        async *subscribe() {
          throw Object.assign(new Error('SECRET_STREAM_URL'), { code: 'ECONNRESET' })
        },
      },
    },
    scope,
    memory: () => ({ prepare: () => undefined, forget: () => {}, retrieve: () => undefined }),
    privateStore: {
      scopeRevision: () => '0', list: () => ({ items: [], total: 0 }), search: () => [],
      searchTerms: () => [], nextFactRevision: () => 1, getByFact: () => undefined,
      remember: () => { throw new Error('unused') }, edit: () => undefined, forget: () => false, runImmediate: (fn) => fn(),
    },
    grants: { policyRevision: () => 0, bumpPolicyRevision: () => 0, listActive: () => [], get: () => undefined, create: () => { throw new Error('unused') }, revoke: () => false, canDisclose: () => false },
    onDiagnostic: (component, code, err) => errors.push({ component, code, err }),
  })

  await new Promise((r) => setTimeout(r, 30))
  assert.equal(handle.eventStreamState(), 'dead')
  assert.ok(errors.some((e) => e.component === 'lifecycle' && e.code === 'event_stream_dead'))
  await handle.dispose()

  const parsed = doctor.parse({
    protocol: 1,
    version: '0.1.3',
    server: 'ready',
    storage: 'ready',
    finding: 'ok',
    controls: 'local-only',
    platform: 'linux-x64',
    supportLevel: 'verified',
    controlsReason: 'ok',
    eventStream: 'dead',
    lastDegradedCode: 'lifecycle:event_stream_dead',
    abnormalExit: true,
    walPending: false,
  })
  assert.equal(parsed.eventStream, 'dead')
  const line = formatDoctorSummary(parsed, { localClientAvailable: true })
  assert.ok(line.includes('event stream dead'))
  assert.ok(line.includes('prior abnormal exit'))
  assert.ok(line.includes('last error: lifecycle:event_stream_dead'))
})

test('attachLifecycleHooks marks event stream dead on premature exit without dispose, but not on dispose', async () => {
  const scope = { id: '11111111-1111-4111-8111-111111111111', hostProjectId: 'p1', canonicalRoot: '/tmp', directory: '/tmp' }
  const noopReg = async () => ({ async dispose() {} })
  const errors = []
  const handle = await attachLifecycleHooks({
    ctx: {
      session: { hook: noopReg, get: async () => undefined },
      tool: { hook: noopReg },
      provider: { get: async () => undefined },
      event: {
        async *subscribe() {
          // Exits prematurely without throwing and without abort.
        },
      },
    },
    scope,
    memory: () => ({ prepare: () => undefined, forget: () => {}, retrieve: () => undefined }),
    privateStore: {
      scopeRevision: () => '0', list: () => ({ items: [], total: 0 }), search: () => [],
      searchTerms: () => [], nextFactRevision: () => 1, getByFact: () => undefined,
      remember: () => { throw new Error('unused') }, edit: () => undefined, forget: () => false, runImmediate: (fn) => fn(),
    },
    grants: { policyRevision: () => 0, bumpPolicyRevision: () => 0, listActive: () => [], get: () => undefined, create: () => { throw new Error('unused') }, revoke: () => false, canDisclose: () => false },
    onDiagnostic: (component, code, err) => errors.push({ component, code, err }),
  })

  await new Promise((r) => setTimeout(r, 30))
  assert.equal(handle.eventStreamState(), 'dead')
  assert.ok(errors.some((e) => e.component === 'lifecycle' && e.code === 'event_stream_dead'))
  await handle.dispose()

  // Clean dispose while waiting on signal must stay active (not dead)
  const errorsClean = []
  const handleClean = await attachLifecycleHooks({
    ctx: {
      session: { hook: noopReg, get: async () => undefined },
      tool: { hook: noopReg },
      provider: { get: async () => undefined },
      event: {
        async *subscribe({ signal }) {
          await new Promise((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', resolve, { once: true })
          })
        },
      },
    },
    scope,
    memory: () => ({ prepare: () => undefined, forget: () => {}, retrieve: () => undefined }),
    privateStore: {
      scopeRevision: () => '0', list: () => ({ items: [], total: 0 }), search: () => [],
      searchTerms: () => [], nextFactRevision: () => 1, getByFact: () => undefined,
      remember: () => { throw new Error('unused') }, edit: () => undefined, forget: () => false, runImmediate: (fn) => fn(),
    },
    grants: { policyRevision: () => 0, bumpPolicyRevision: () => 0, listActive: () => [], get: () => undefined, create: () => { throw new Error('unused') }, revoke: () => false, canDisclose: () => false },
    onDiagnostic: (component, code, err) => errorsClean.push({ component, code, err }),
  })
  assert.equal(handleClean.eventStreamState(), 'active')
  await handleClean.dispose()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(handleClean.eventStreamState(), 'active')
  assert.equal(errorsClean.length, 0)
})

test('openStorage logs sanitized diagnostic on failure and formatDoctorSummary handles walPending', async () => {
  const originalError = console.error
  const lines = []
  console.error = (...args) => lines.push(args.join(' '))
  try {
    const res = await openStorage()
    assert.equal(res.finding, 'driver unavailable')
  } finally {
    console.error = originalError
  }
  assert.ok(lines.some((l) => l.startsWith('[novera] storage: driver_unavailable')))

  const walLine = formatDoctorSummary(
    {
      finding: 'ok',
      controls: 'local-only',
      platform: 'linux-x64',
      supportLevel: 'verified',
      controlsReason: 'ok',
      walPending: true,
    },
    { localClientAvailable: true },
  )
  assert.ok(walLine.includes('WAL cleanup pending'))

  const macArm = getPlatformMatrix('darwin', 'arm64')
  const macX64 = getPlatformMatrix('darwin', 'x64')
  assert.equal(macArm.supportLevel, 'locked')
  assert.equal(macX64.supportLevel, 'locked')
  assert.equal(macArm.matrix.find((m) => m.target === 'darwin-arm64')?.support, 'locked')
  assert.equal(macArm.matrix.find((m) => m.target === 'darwin-x64')?.support, 'locked')
})
