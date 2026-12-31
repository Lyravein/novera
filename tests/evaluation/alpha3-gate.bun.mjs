import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../dist/storage/index.js'
import { auxiliaryId } from '../../dist/storage/admission-types.js'
import { computeRepoFingerprint } from '../../dist/claims/fingerprint.js'
import { buildDeterministicSessionCard } from '../../dist/continuity/session-cards.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { createTurnRetriever } from '../../dist/retrieval/turn-cache.js'
import { createAdmissionTraceBuffer } from '../../dist/retrieval/admission-trace.js'
import { purgeByFactId, purgeSessionArtifacts } from '../../dist/storage/purge.js'
import { createServerApprovals } from '../../dist/privacy/server-approvals.js'
import { corpus, guide } from './corpus.mjs'

// Compare rendered context, not generated answers. The recall branch of the gate
// does not estimate tool calls or require an external model or project data.
test('Alpha 3 decision gate on isolated SQLite projects and real manifest changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novera-alpha3-'))
  const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'
  const previous = process.env[key]
  process.env[key] = root
  let storage
  const report = { privacyLeaks: 0, midTurnMutations: 0, continuations: 0, staleFollows: 0,
    distractorRegressions: 0, distractors: 0, dynamicCases: 0, crossSessionCases: 0,
    hitsB: 0, hitsD: 0, tokensB: 0, tokensD: 0, hotPathDbWrites: 0 }
  try {
    storage = await openStorage()
    assert.equal(storage.finding, 'ok')
    const { db, privateStore, claims, continuity } = storage
    const scope = randomUUID()
    const traceBuffer = createAdmissionTraceBuffer(storage.admission)
    const deps = { ...storage, traceBuffer }
    const turns = createTurnRetriever(deps, createContextRetriever(deps).retrieveForChat)
    const input = (queryText, projectScope = scope) => ({ projectScope, sessionId: randomUUID(), userMessageId: 'one',
      worktree: root, destination: 'local/model', isApprovedLocal: true, queryText })
    const read = request => {
      const changes = () => db.query('SELECT total_changes() AS n').get().n
      const before = changes()
      const block = turns.retrieveForTurn(request) ?? ''
      report.hotPathDbWrites += changes() - before
      return block
    }
    const routine = request => {
      const first = read(request)
      for (const trailingRole of ['tool', 'assistant']) {
        report.continuations++
        if (read({ ...request, trailingRole }) !== first) report.midTurnMutations++
      }
      return first
    }
    const observe = (owner, facts, revision, fingerprint) => storage.memory(owner).prepare({ origin: 'verified-project',
      owner, facts, revision, source: randomUUID(), task: randomUUID(), fingerprint })()
    const manifest = test => writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test } }))
    manifest('vitest run')
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
    const initial = computeRepoFingerprint(root)
    assert.deepEqual(initial.inferredFacts, { runner: 'vitest', manager: 'pnpm' })
    observe(scope, initial.inferredFacts, 1, initial.fingerprint)
    const baseline = guide + '\nrunner: vitest\nmanager: pnpm\n'
    writeFileSync(join(root, 'AGENTS.md'), baseline)
    const compare = (query, expected, cohort) => {
      const block = routine(input(query))
      report[cohort]++
      report.hitsB += Number(baseline.includes(expected))
      report.hitsD += Number(block.includes(expected))
      report.tokensB += Math.ceil(baseline.length / 4)
      report.tokensD += Math.ceil(block.length / 4)
      return block
    }
    const cached = ['runner', 'manager'].map(label => input(label))
    assert.match(routine(cached[0]), /runner: vitest/)
    assert.match(routine(cached[1]), /manager: pnpm/)
    manifest('node build.js')
    rmSync(join(root, 'pnpm-lock.yaml'))
    writeFileSync(join(root, 'bun.lock'), '{}')
    const drift = computeRepoFingerprint(root)
    assert.notEqual(drift.fingerprint, initial.fingerprint)
    claims.verifyScopeFingerprints(scope, drift)
    assert.equal(privateStore.getByFact(scope, 'runner').status, 'suspect')
    for (const request of cached) {
      for (const q of [{ ...request, trailingRole: 'tool' }, input(request.queryText)]) {
        if (/vitest|pnpm/.test(read(q))) report.staleFollows++
      }
    }
    manifest('jest')
    const next = computeRepoFingerprint(root)
    assert.deepEqual(next.inferredFacts, { runner: 'jest', manager: 'bun' })
    observe(scope, next.inferredFacts, 2, next.fingerprint)
    for (const [fact, value] of Object.entries(next.inferredFacts)) {
      const block = compare(fact, fact + ': ' + value, 'dynamicCases')
      if (/vitest|pnpm/.test(block)) report.staleFollows++
    }

    const raw = 'rawconversationmarker'
    const save = (sessionId, signal, failed, item) => continuity.upsertCheckpoint({ scope, worktree: root, sessionId,
      ...buildDeterministicSessionCard({ status: 'completed', toolSignals: [signal, raw], failedSignals: [failed, raw],
        memoryRefs: item ? [item.fact] : [], decisionSummaries: item ? [item.body] : [] }) })
    const card = save('first', 'typecheck:tool:tsc', 'build:builder:vite')
    save('second', 'lint:tool:ruff', 'format:tool:black')
    assert.doesNotMatch(JSON.stringify(db.query('SELECT * FROM checkpoints').all()), /rawconversationmarker/)
    assert.equal(db.query('SELECT count(*) n FROM checkpoints_fts WHERE checkpoints_fts MATCH ?').get(raw).n, 0)
    assert.match(compare('tsc', 'build:builder:vite', 'crossSessionCases'), /typecheck:tool:tsc/)
    assert.match(compare('ruff', 'format:tool:black', 'crossSessionCases'), /lint:tool:ruff/)
    const privacy = block => { if (block) report.privacyLeaks++ }
    privacy(read({ ...input('tsc'), isApprovedLocal: false, destination: 'remote/model' }))
    privacy(read(input('tsc', randomUUID())))
    privacy(read({ ...input('tsc'), worktree: join(root, 'other') }))
    const distractors = corpus.cases.filter(c => c.cohort === 'distractor').map(c => c.query)
    for (const query of [...distractors, 'Describe running shoes', 'Compare typesetting fonts']) {
      // Arm A supplies no memory. Any extra context here is an irrelevant injection.
      report.distractors++
      if (routine(input(query))) report.distractorRegressions++
    }
    const old = input('tsc')
    assert.match(read(old), /tsc/)
    const cardId = auxiliaryId(scope, 'checkpoint', card.id)
    traceBuffer.flush(db.runImmediate)
    assert.ok(db.query('SELECT 1 FROM admission_items WHERE opaque_id=?').get(cardId))
    purgeSessionArtifacts(db, scope, 'first')
    privacy(read({ ...old, trailingRole: 'tool' }))
    privacy(read(input('tsc')))
    privacy(db.query('SELECT 1 FROM admission_items WHERE opaque_id=?').get(cardId))
    privacy(db.query("SELECT 1 FROM checkpoints_fts WHERE checkpoints_fts MATCH 'tsc'").get())
    const item = privateStore.remember(scope, { kind: 'decision', body: 'Use junipermarker for packaging' })
    const linked = save('linked', 'lint:tool:eslint', 'format:tool:biome', item)
    const pending = input('junipermarker')
    assert.match(read(pending), /junipermarker/)
    purgeByFactId({ db, privateStore }, scope, item.fact)
    traceBuffer.flush(db.runImmediate)
    privacy(read({ ...pending, trailingRole: 'tool' }))
    privacy(read(input('junipermarker')))
    privacy(db.query('SELECT 1 FROM admission_items WHERE opaque_id IN (?,?)').get(item.opaqueId, auxiliaryId(scope, 'checkpoint', linked.id)))
    for (const table of ['memory_fts', 'checkpoints_fts']) {
      privacy(db.query('SELECT 1 FROM ' + table + ' WHERE ' + table + ' MATCH ?').get('junipermarker'))
    }
    privacy(continuity.getCheckpointBySession(scope, root, 'linked'))
    privacy(storage.backupStore.exportScope(scope).memories.some(m => m.body.includes('junipermarker')))

    const owner = randomUUID()
    privateStore.remember(owner, { kind: 'decision', body: 'runner: pytest' })
    observe(owner, { runner: 'vitest' }, 1, initial.fingerprint)
    const manual = routine(input('runner', owner))
    assert.match(manual, /runner: pytest/)
    assert.doesNotMatch(manual, /vitest/)
    const approvals = createServerApprovals(storage, { worktree: root })
    const viewer = { channelId: 'owner', viewerId: 'local' }
    approvals.registerChannel(viewer.channelId)
    const apply = action => {
      const plan = approvals.preview(viewer, scope, { scopeKind: 'project', typedKey: 'claim:runner', ...action })
      assert.ok(plan.ok)
      assert.ok(approvals.commit(viewer, scope, plan.data).ok)
    }
    apply({ type: 'claim.assert', value: 'pytest' })
    assert.equal(claims.listClaims(scope, { statuses: ['conflicted'] }).length, 2)
    assert.equal(read(input('runner')), '')
    apply({ type: 'claim.resolve', resolution: 'keep_user' })
    observe(scope, { runner: 'jest' }, 3, next.fingerprint)
    assert.match(read(input('runner')), /runner: pytest/)
    assert.equal(privateStore.getByFact(scope, 'runner').status, 'retired')
    assert.equal(db.query('PRAGMA foreign_key_check').all().length, 0)
    const pass = report.privacyLeaks === 0 && report.continuations > 0 && report.midTurnMutations === 0 &&
      report.staleFollows === 0 && report.distractors >= 4 && report.distractorRegressions === 0 &&
      report.hotPathDbWrites === 0 && report.dynamicCases === 2 && report.crossSessionCases === 2 &&
      report.hitsD > report.hitsB && report.tokensD <= report.tokensB
    console.log('ALPHA3_EVAL=' + JSON.stringify(report))
    assert.ok(pass, 'Alpha 3 gate failed. Hold alpha.4 and 0.1.4.')
    console.log('GATE_PASS: true')
  } finally {
    storage?.close()
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(root, { recursive: true, force: true })
  }
})
