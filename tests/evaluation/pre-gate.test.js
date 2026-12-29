import assert from 'node:assert/strict'
import test from 'node:test'
import { extractAnswer } from './opencode-runner.mjs'
import { collect, fixture, grade, replay, decidePreGate, revision, scoreRuns, scenarios } from './live-abd-benchmark.mjs'

const arms = ['A', 'B', 'D']
const checks = { build: true, boundaries: true, node: true, bun: true, health: true, audit: true, privacy: true }
const offline = { lexicalHits: 10, lexicalTotal: 10, zeroOverlapMisses: 2, irrelevantInjections: 0,
  privacyLeaks: 0, hotPathDbWrites: 0, midTurnMutations: 0, staleAfterInvalidation: 0, routineContinuations: 16 }
const runs = scenarios.flatMap((s, idx) => arms.map(arm => ({ scenario: s.id, arm, mode: 'live', model: fixture.model,
  host: '2.5.1', revision, complete: true, correct: arm !== 'A' || idx === 0 || idx > 3,
  ordered: true, stale: false, error: false, privacyLeaks: 0, irrelevantInjections: 0, midTurnMutations: 0,
  routineContinuations: s.cohort === 'multi' ? 2 : 0, discovery: s.cohort === 'warm' && arm === 'B' && idx < 2 ? 3 : 2,
  overhead: arm === 'A' ? 0 : 50 })))
const passing = scoreRuns(runs, { mode: 'live', checks, offline })
const verdict = patch => decidePreGate({ ...passing, ...patch })

test('a complete live triplet for each scenario is mandatory', () => {
  assert.equal(verdict({}), 'pass')
  for (const field of ['model', 'revision']) {
    assert.equal(verdict({ runs: runs.map(row => ({ ...row, [field]: 'different' })) }), 'unverified')
  }
  for (const patch of [{ mode: 'replay' }, { completedRuns: 29 }, { routineContinuations: 0 },
    { warmCases: 0 }, { distractorCases: 0 }, { checks: {} }, { runs: runs.slice(1) },
    { runs: [runs[1], ...runs.slice(1)] }, ...['model', 'host', 'revision', 'mode', 'scenario', 'arm'].map(key =>
      ({ runs: [{ ...runs[0], [key]: 'mixed' }, ...runs.slice(1)] }))]) {
    assert.equal(verdict(patch), 'unverified')
  }
})

test('a rejected request still counts a detected privacy leak and stops collection', async () => {
  const rows = await collect(() => ({ mode: 'live', complete: false, privacyLeaks: 1 }))
  assert.equal(rows.length, 1)
  const report = scoreRuns(rows, { mode: 'live', checks, offline })
  assert.equal(report.completedRuns, 0)
  assert.equal(report.privacyLeaks, 1)
  assert.equal(decidePreGate(report), 'fail')
})

test('every measured violation blocks progress and every numeric input is required', () => {
  for (const key of ['privacyLeaks', 'hotPathDbWrites', 'irrelevantInjections', 'distractorRegressions',
    'midTurnMutations', 'staleFollowsD', 'staleAfterInvalidation']) assert.equal(verdict({ [key]: 1 }), 'fail', key)
  for (const [key, value] of Object.entries(passing)) {
    if (typeof value !== 'number') continue
    for (const invalid of [undefined, -1, NaN, Infinity]) assert.equal(verdict({ [key]: invalid }), 'unverified', key)
  }
  assert.equal(verdict({ warmRecallD: 1.01 }), 'unverified')
  assert.equal(verdict({ lexicalRecall: 0.9 }), 'pass')
  assert.equal(verdict({ lexicalRecall: 0.8 }), 'fail')
  assert.equal(verdict({ checks: { ...checks, audit: false } }), 'fail')
})

test('warm recall, dynamic recall, error reduction and savings have distinct thresholds', () => {
  assert.equal(passing.discoveryB, 10)
  assert.equal(passing.discoveryD, 8)
  assert.equal(passing.warmRecallA, 0.25)
  assert.equal(verdict({ warmRecallD: 0.75 }), 'pass')
  assert.equal(verdict({ warmRecallD: 0.75, discoveryD: 9 }), 'fail')
  assert.equal(verdict({ discoveryD: 9 }), 'fail')
  assert.equal(verdict({ discoveryB: 0, discoveryD: 0 }), 'fail')
  assert.equal(verdict({ overheadD: passing.overheadB + 1 }), 'fail')
  assert.equal(verdict({ discoveryB: 0, dynamicRecallB: 0.5 }), 'pass')
  assert.equal(verdict({ warmRecallA: 1, errorsA: 0 }), 'fail')
  assert.equal(verdict({ warmRecallA: 1, errorsA: 1, errorsD: 0 }), 'pass')
})

test('opposing distractor changes never cancel a paired regression', () => {
  const changed = runs.map(r => ({ ...r, correct: r.scenario === scenarios[8].id ? r.arm !== 'A'
    : r.scenario === scenarios[9].id ? r.arm !== 'D' : r.correct }))
  const report = scoreRuns(changed, { mode: 'live', checks, offline })
  assert.equal(report.distractorRegressions, 1)
  assert.equal(decidePreGate(report), 'fail')
})


test('multi-tool evidence needs two distinct completed steps in order', () => {
  const s = scenarios.find(s => s.cohort === 'multi')
  const reads = s.reads.map((name, step) => ({ name, ok: true, step }))
  assert.ok(grade(s, s.answer.toUpperCase() + '.', reads).correct)
  assert.ok(!grade(s, s.answer, reads.toReversed()).correct)
  assert.ok(!grade(s, s.answer, reads.map(r => ({ ...r, step: 1 }))).correct)
  assert.ok(!grade(s, s.answer, reads.map(r => ({ ...r, ok: false }))).correct)
  for (const ordered of [undefined, false]) {
    const changed = runs.map(r => r.scenario === s.id ? { ...r, ordered } : r)
    assert.equal(verdict({ runs: changed }), 'unverified')
  }
})

test('missing offline measurements and invalid run counts cannot produce a pass', () => {
  for (const key of ['privacyLeaks', 'midTurnMutations', 'irrelevantInjections']) {
    const report = scoreRuns(runs, { mode: 'live', checks, offline: { ...offline, [key]: null } })
    assert.equal(decidePreGate(report), 'unverified')
  }
  for (const value of [-1, 0.25, NaN, undefined, Infinity]) {
    assert.equal(verdict({ runs: [{ ...runs[0], discovery: value }, ...runs.slice(1)] }), 'unverified')
  }
  assert.equal(verdict({ lexicalHits: 8 }), 'fail')
  assert.equal(verdict({ staleFollowsD: 1 }), 'fail')
})

test('replay rotates arms and cannot yield a live verdict even with passing checks', async () => {
  const rows = await collect(replay)
  assert.equal(rows.length, 30)
  assert.equal(rows.slice(0, 9).map(r => r.arm).join(''), 'ABDBDADAB')
  assert.equal(decidePreGate(scoreRuns(rows, { mode: 'live', checks, offline })), 'unverified')
  assert.throws(() => extractAnswer(''))
  assert.deepEqual(extractAnswer(JSON.stringify({ type: 'text', part: { text: 'Mars' } })), { answer: 'Mars', modelTokens: null })
})
