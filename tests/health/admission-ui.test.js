import assert from 'node:assert/strict'
import test from 'node:test'
import { ControlRequest } from '../../dist/control/protocol.js'
import { createServerApprovals } from '../../dist/privacy/server-approvals.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { isPrivateCommand } from '../../dist/ui/commands.js'
import { formatAdmissionWhyLines, readOwnerPanel, runWhyCommand } from '../../dist/ui/admission.js'
import { admissionEvent } from './admission-fixture.js'

const scope = '11111111-1111-4111-8111-111111111111'
const item = { scope, opaqueId: 'm_1234567890', kind: 'note', body: 'private-marker' }
const request = { scopeKind: 'project' }
test('only strict project admission queries are accepted', () => {
  assert.ok(isPrivateCommand('why'))
  const parse = payload => ControlRequest.safeParse({ id: 'req-1', token: 'a'.repeat(64), op: 'read.admission', payload })
  assert.equal(parse(request).data.payload.limit, 10)
  assert.ok(parse({ ...request, limit: 50, onlyAbstained: true }).success)
  for (const patch of [{ scopeKind: 'global' }, { scope: scope }, { limit: 0 }, { limit: 51 }, { limit: 1.1 }, { onlyAbstained: 1 }]) {
    assert.equal(parse({ ...request, ...patch }).success, false)
  }
})

test('owner sees a sanitized page without flushing, including pending near misses and persisted duplicates', () => {
  let resolutions = 0
  const stored = []
  const traceBuffer = createAdmissionTraceBuffer({ listRecent: () => stored,
    recordBatch: rows => stored.push(...rows.filter(r => !stored.some(s => s.id === r.id))) })
  const approvals = createServerApprovals({ db: {}, grants: {}, privateStore: {
    resolveByOpaqueIds(project) { assert.equal(project, scope); resolutions++; return new Map([[item.opaqueId, item]]) },
  } }, { traceBuffer })
  const viewer = { channelId: 'channel', viewerId: 'viewer' }
  const read = (payload = request, project = scope) => approvals.readAdmission(viewer, project, payload)
  assert.equal(read().ok, false)
  approvals.registerChannel(viewer.channelId)
  assert.equal(read({ scopeKind: 'global' }).ok, false)
  assert.equal(read(request, 'global').ok, false)
  assert.equal(read(request, 'unowned').ok, false)
  assert.match(formatAdmissionWhyLines(read().data.events).join(' '), /No admission history/)
  const miss = { ...admissionEvent(scope, item), outcome: 'abstained', abstainReason: 'below_threshold', selectedCount: 0, createdAt: 1 }
  Object.assign(miss.items[0], { score: 0.31, decision: 'filtered_coverage', body: item.body })
  traceBuffer.push(miss)
  for (let i = 2; i <= 55; i++) traceBuffer.push({ ...admissionEvent(scope, item), createdAt: i, path: item.body })
  const newest = { ...admissionEvent(scope, item), outcome: 'reused', createdAt: 56 }
  traceBuffer.push(newest)
  stored.push(newest)
  const page = read().data.events
  assert.equal(page.length, 10)
  assert.equal(resolutions, 1)
  assert.equal(page[0].pending, false)
  assert.equal(page[1].pending, true)
  assert.equal(page[1].items[0].kind, 'note')
  assert.equal(read({ ...request, limit: 50 }).data.events.length, 50)
  assert.equal(traceBuffer.pendingCount(), 56)
  assert.equal(stored.length, 1)
  const abstained = read({ ...request, onlyAbstained: true }).data.events
  assert.equal(abstained.length, 1)
  const events = [...abstained, ...page]
  for (const key of [item.body, 'sessionHash', 'turnId', 'sourceScope', scope, newest.id]) assert.ok(!JSON.stringify(events).includes(key))
  const message = formatAdmissionWhyLines(events).join(' ')
  for (const label of ['abstained: below_threshold', item.opaqueId, 'filtered_coverage', '0.31', 'pending', 'injected', 'reused']) assert.ok(message.includes(label), label)
  traceBuffer.flush(fn => fn())
  assert.equal(read({ ...request, limit: 50 }).data.events.filter(e => e.pending).length, 0)
  approvals.revokeChannel(viewer.channelId)
  assert.equal(read().ok, false)
})

test('late replies after a scope change are discarded and unavailable reads show no details', async () => {
  const messages = []
  const ctx = { ui: { dialog: { alert: m => messages.push(m.message) }, toast: { show: m => messages.push(m.message) } } }
  let current = true
  const args = { ctx, signal: new AbortController().signal, isSameLocation: () => current }
  await runWhyCommand({ ...args, client: { request: async () => ({ ok: false }) } })
  assert.match(messages.pop(), /unavailable/)
  await runWhyCommand({ ...args, client: { request: async () => { current = false; return { ok: true, data: { events: [] } } } } })
  assert.deepEqual(messages, [])
})

test('stale or malformed labels are excluded and a revoked owner cannot finish a read', () => {
  const event = admissionEvent(scope, item)
  event.items.push({ ...event.items[0], opaqueId: 'm_1234567891' },
    { ...event.items[0], opaqueId: 'private-marker' }, { ...event.items[0], decision: 'private-marker' },
    { ...event.items[0], sourceScope: 'other' }, { ...event.items[0], score: Infinity })
  const viewer = { channelId: 'channel', viewerId: 'viewer' }
  let revoke = false
  const approvals = createServerApprovals({ db: {}, grants: {}, privateStore: {
    resolveByOpaqueIds() {
      if (revoke) approvals.revokeChannel(viewer.channelId)
      return new Map([[item.opaqueId, item]])
    },
  } }, { traceBuffer: { listRecent: () => [{ ...event, pending: true }] } })
  approvals.registerChannel(viewer.channelId)
  const read = () => approvals.readAdmission(viewer, scope, request)
  const data = read().data
  assert.equal(data.events[0].items.length, 1)
  assert.ok(!JSON.stringify(data).includes('private-marker'))
  revoke = true
  assert.equal(read().ok, false)
})

test('a purge during label resolution discards the old page, and database failures fail closed', () => {
  let generation = 0
  const viewer = { channelId: 'channel', viewerId: 'viewer' }
  const approvals = createServerApprovals({ db: {}, grants: {}, privateStore: {
    changeStamp: () => String(generation),
    resolveByOpaqueIds() { generation++; return new Map([[item.opaqueId, item]]) },
  } }, { traceBuffer: { listRecent() {
    if (generation > 1) throw Error('Read unavailable')
    return generation ? [] : [{ ...admissionEvent(scope, item), pending: false }]
  } } })
  approvals.registerChannel(viewer.channelId)
  const read = () => approvals.readAdmission(viewer, scope, request)
  assert.deepEqual(read(), { ok: true, data: { events: [] } })
  generation++
  assert.deepEqual(read(), { ok: false, code: 'unavailable' })
})

test('panel publishes neither snapshot when access or location changes during either read', async () => {
  for (const change of ['none', 'stats', 'page', 'abort', 'revoked']) {
    let current = true
    const controller = new AbortController()
    const result = await readOwnerPanel({ async request(op, input) {
      assert.equal(input.scopeKind, 'project')
      if (op === 'read.stats') {
        if (change === 'stats') current = false
        return { ok: true, data: { counts: {} } }
      }
      assert.ok(current)
      assert.equal(op, 'read.admission')
      assert.equal(input.limit, 1)
      if (change === 'abort') controller.abort()
      if (change === 'page') current = false
      return { ok: change !== 'revoked', data: { events: [] } }
    } }, controller.signal, () => current)
    if (change === 'none') assert.equal(result.summary, 'No admission history')
    else assert.equal(result, undefined)
  }
})
