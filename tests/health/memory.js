import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { openStorage } from '../node_modules/@lyravein/novera/dist/storage/index.js'

export async function exercise() {
  const one = await openStorage(), two = await openStorage()
  try {
    const a = uuid(), b = uuid()
    const first = one.memory(a), peer = two.memory(a), other = two.memory(b)
    const event = (revision, runner) => ({ owner: a, origin: 'verified-project', task: uuid(),
      source: uuid(), revision, facts: { runner } })
    const local = (scope = a) => ({ purpose: 'chat', model: 'local/a', approvedLocalModel: 'local/a', scope })
    const read = () => first.retrieve('runner', local)
    const initial = event(1, 'jest')
    initial.facts.manager = 'npm'
    assert.equal(first.prepare({ ...initial, origin: 'command' }), undefined)
    assert.equal(first.prepare({ ...initial, raw: 'SENSITIVE_CANARY' }), undefined)
    assert.equal(first.prepare(event(5, 'jest SENSITIVE_CANARY')), undefined)
    assert.equal(other.prepare(initial), undefined)
    const duplicate = peer.prepare(initial)
    assert.equal(first.prepare(initial)(), true)
    assert.equal(duplicate(), false)
    assert.equal(peer.prepare(initial)(), false)
    assert.match(read(), /runner: jest/)
    assert.equal(other.retrieve('runner', () => local(b)), undefined)
    assert.equal(other.prepare({ ...event(1, 'pytest'), owner: b })(), true)
    assert.match(other.retrieve('runner', () => local(b)), /pytest/)
    assert.equal(first.retrieve('runner', () => local(b)), undefined)
    assert.equal(first.retrieve('runner', () => undefined), undefined)
    let calls = 0
    assert.equal(first.retrieve('runner', () => ++calls === 1 ? local() : { ...local(), model: 'remote' }), undefined)
    assert.equal(calls, 2)
    const delayed = peer.prepare(event(2, 'jest'))
    first.prepare(event(3, 'vitest'))()
    delayed()
    assert.match(read(), /vitest/)
    assert.equal(first.retrieve('jest', local), undefined)
    peer.prepare(event(3, 'pytest'))()
    assert.equal(read(), undefined)
    first.prepare(event(4, 'jest'))()
    assert.match(read(), /jest/)
    const interrupted = event(5, 'vitest')
    const pending = peer.prepare(interrupted)
    calls = 0
    assert.equal(first.retrieve('runner', () => {
      if (++calls === 2) peer.forget('runner')
      return local()
    }), undefined)
    assert.equal(pending(), false)
    assert.equal(first.prepare(interrupted)(), false)
    assert.equal(peer.prepare(initial)(), false)
    assert.equal(read(), undefined)
    assert.match(first.retrieve('manager', local), /npm/)
    assert.match(other.retrieve('runner', () => local(b)), /pytest/)
  } finally { one.close(); two.close() }
}
