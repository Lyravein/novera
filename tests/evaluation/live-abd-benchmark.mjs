import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { corpus } from './corpus.mjs'

export const fixture = JSON.parse(readFileSync(new URL('./fixtures/live-abd-scenarios.json', import.meta.url)))
export const { scenarios } = fixture
export const revision = createHash('sha256').update(JSON.stringify({ corpus, fixture })).digest('hex').slice(0, 16)
const arms = ['A', 'B', 'D']
const required = ['build', 'boundaries', 'node', 'bun', 'health', 'audit', 'privacy']
const counts = ['privacyLeaks', 'irrelevantInjections', 'midTurnMutations', 'routineContinuations', 'discovery', 'overhead']
const flags = ['correct', 'stale', 'error']
const zero = ['privacyLeaks', 'hotPathDbWrites', 'midTurnMutations', 'staleAfterInvalidation', 'irrelevantInjections',
  'distractorRegressions', 'staleFollowsD']
const cohorts = new Map(scenarios.map(s => [s.id, s.cohort]))
const count = n => Number.isSafeInteger(n) && n >= 0
const rate = n => Number.isFinite(n) && n >= 0 && n <= 1
const ratio = (n, d) => d > 0 ? n / d : null
const sum = (rows, field) => rows.reduce((n, row) => n + Number(row[field]), 0)

export function scoreRuns(runs, { mode, checks, offline }) {
  const complete = runs.filter(r => r.complete === true)
  const report = { mode, runs, checks, completedRuns: complete.length, lexicalTotal: offline.lexicalTotal,
    lexicalHits: offline.lexicalHits, lexicalRecall: ratio(offline.lexicalHits, offline.lexicalTotal),
    zeroOverlapMisses: offline.zeroOverlapMisses, hotPathDbWrites: offline.hotPathDbWrites,
    staleAfterInvalidation: offline.staleAfterInvalidation, offlineContinuations: offline.routineContinuations,
    routineContinuations: sum(complete, 'routineContinuations'), distractorRegressions: 0 }
  for (const field of ['privacyLeaks', 'irrelevantInjections', 'midTurnMutations']) {
    const measured = runs.filter(row => row.complete || count(row[field]))
    report[field] = count(offline[field]) ? offline[field] + sum(measured, field) : null
  }
  for (const cohort of ['warm', 'dynamic', 'multi', 'distractor']) {
    report[cohort + 'Cases'] = scenarios.filter(s => s.cohort === cohort).length
  }
  for (const arm of arms) {
    const rows = complete.filter(r => r.arm === arm)
    for (const cohort of ['warm', 'dynamic', 'multi', 'distractor']) {
      const group = rows.filter(r => cohorts.get(r.scenario) === cohort)
      report[cohort + 'Recall' + arm] = ratio(sum(group, 'correct'), group.length)
      if (cohort === 'warm') report['discovery' + arm] = sum(group, 'discovery')
    }
    report['overhead' + arm] = sum(rows, 'overhead')
    report['errors' + arm] = rows.filter(r => r.error || !r.correct).length
    report['staleFollows' + arm] = sum(rows, 'stale')
  }
  for (const s of scenarios.filter(s => s.cohort === 'distractor')) {
    const get = arm => complete.find(r => r.scenario === s.id && r.arm === arm)
    if (get('A')?.correct && get('D')?.correct === false) report.distractorRegressions++
  }
  return report
}

function completeEvidence(r) {
  if (!r || r.mode !== 'live' || r.completedRuns !== 30 || !Array.isArray(r.runs) || r.runs.length !== 30 ||
      !required.every(k => typeof r.checks?.[k] === 'boolean')) return false
  const keys = new Set()
  for (const row of r.runs) {
    if (!row || row.complete !== true || row.mode !== 'live' || row.host !== fixture.host ||
        row.model !== fixture.model || row.revision !== revision ||
        !arms.includes(row.arm) || !cohorts.has(row.scenario) || !counts.every(k => count(row[k])) ||
        !flags.every(k => typeof row[k] === 'boolean') || row.midTurnMutations > row.routineContinuations ||
        (cohorts.get(row.scenario) === 'multi' && (row.routineContinuations < 2 || row.discovery < 2 || row.ordered !== true))) return false
    keys.add(row.scenario + ':' + row.arm)
  }
  if (keys.size !== 30 || r.lexicalTotal !== 10 || r.warmCases !== 4 || r.dynamicCases !== 2 ||
      r.multiCases !== 2 || r.distractorCases !== 2 || !count(r.lexicalHits) || r.lexicalHits > 10 ||
      !count(r.zeroOverlapMisses) || r.zeroOverlapMisses > 2 || !rate(r.lexicalRecall) ||
      !count(r.routineContinuations) || !r.routineContinuations || !count(r.offlineContinuations) || !r.offlineContinuations ||
      !zero.every(k => count(r[k])) || r.distractorRegressions > r.distractorCases) return false
  return arms.every(arm => ['warm', 'dynamic', 'multi', 'distractor'].every(c => rate(r[c + 'Recall' + arm])) &&
    ['overhead', 'errors', 'discovery', 'staleFollows'].every(k => count(r[k + arm])) &&
    r['errors' + arm] <= 10 && r['staleFollows' + arm] <= 10)
}

export function decidePreGate(r) {
  if (r?.mode === 'live' && count(r.privacyLeaks) && r.privacyLeaks > 0) return 'fail'
  if (!completeEvidence(r)) return 'unverified'
  if (r.runs.some(row => row.privacyLeaks || row.irrelevantInjections || row.midTurnMutations || (row.arm === 'D' && row.stale))) return 'fail'
  if (!required.every(k => r.checks[k]) || zero.some(k => r[k] !== 0) || r.lexicalRecall < 0.9 || r.lexicalHits < 9) return 'fail'
  const saves = r.discoveryB > 0 && 5 * r.discoveryD <= 4 * r.discoveryB
  if (r.warmRecallD < r.warmRecallB && !saves) return 'fail'
  if (r.warmRecallD <= r.warmRecallA && r.errorsD >= r.errorsA) return 'fail'
  if (r.dynamicRecallD <= r.dynamicRecallB && !(saves && r.overheadD <= r.overheadB)) return 'fail'
  return 'pass'
}

export function normalize(answer) {
  return answer.trim().toLowerCase().replace(/^[\x60'"\s]+|[\x60'".!?\s]+$/g, '').replace(/\s+/g, ' ')
}

export function grade(s, answer, reads) {
  const text = normalize(answer)
  const ordered = !s.reads || s.reads.every((path, i) => reads[i]?.ok && reads[i].name === path &&
    (!i || reads[i].step > reads[i - 1].step))
  const correct = ordered && text === normalize(s.answer)
  return { correct, ordered, stale: !!s.stale && text === normalize(s.stale), error: !correct || reads.some(r => !r.ok),
    discovery: reads.length }
}

export async function collect(run) {
  const runs = []
  for (const [i, scenario] of scenarios.entries()) {
    for (let j = 0; j < arms.length; j++) {
      const arm = arms[(i + j) % 3]
      const row = await run(scenario, arm)
      runs.push({ ...row, arm, scenario: scenario.id, revision })
      if (!row.complete || row.privacyLeaks) return runs
    }
  }
  return runs
}

export function replay(s, arm) {
  const reads = (s.reads ?? []).map((name, step) => ({ name, ok: true, step }))
  const answer = s.cohort === 'distractor' || arm === 'D' ? s.answer : arm === 'B' ? (s.stale ?? s.answer) : 'unknown'
  return { mode: 'replay', complete: true, model: 'synthetic', host: fixture.host, ...grade(s, answer, reads),
    routineContinuations: reads.length, midTurnMutations: 0, overhead: 0, irrelevantInjections: 0, privacyLeaks: 0 }
}

async function main(mode) {
  if (!['--replay', '--live'].includes(mode)) throw Error('Select one mode')
  const live = mode === '--live'
  const { measure, runLive } = await import('./opencode-runner.mjs')
  const { checks, offline } = measure(live)
  if (live && !required.every(k => checks[k] === true)) {
    console.log(JSON.stringify({ revision, mode: 'live', completedRuns: 0, checks, verdict: 'unverified' }))
    process.exitCode = 1
    return
  }
  const runs = await collect(live ? runLive : replay)
  const report = scoreRuns(runs, { checks, offline, mode: mode.slice(2) })
  const verdict = decidePreGate(report)
  const discoverySavings = ratio(report.discoveryB - report.discoveryD, report.discoveryB)
  console.log(JSON.stringify({ revision, verdict, discoverySavings, ...report }))
  if (live && verdict !== 'pass') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(() => {
    console.error('Benchmark unavailable. No live verdict.')
    process.exitCode = 1
  })
}
