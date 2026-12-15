import assert from 'node:assert/strict'
import test from 'node:test'
import { isVerifiedFreeModel, selectReflectionModel } from '../../dist/inference/selector.js'
import { classifyCommandSignal } from '../../dist/learning/episodes.js'
import { createReflectionWorker } from '../../dist/learning/reflection.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { selectProactiveLines } from '../../dist/retrieval/proactive.js'

test('isVerifiedFreeModel and selectReflectionModel enforce cost and policy boundaries', () => {
  assert.equal(isVerifiedFreeModel({ cost: undefined }), false)
  assert.equal(isVerifiedFreeModel({ cost: [] }), false)
  assert.equal(isVerifiedFreeModel({ cost: [{ input: 0.5, output: 1 }] }), false)
  assert.equal(isVerifiedFreeModel({ cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }), true)

  const paidRemote = { id: 'paid', providerID: 'rem', enabled: true, isApprovedLocal: false, cost: [{ input: 1, output: 2 }] }
  const freeRemote = { id: 'free', providerID: 'rem', enabled: true, isApprovedLocal: false, cost: [{ input: 0, output: 0 }] }
  const local = { id: 'one', providerID: 'loc', enabled: true, isApprovedLocal: true }

  assert.deepEqual(
    selectReflectionModel({ mode: 'offline', models: [local, freeRemote], canDiscloseRemote: () => true }),
    { ok: false, reason: 'offline' },
  )
  assert.deepEqual(
    selectReflectionModel({ mode: 'local', models: [freeRemote, paidRemote], canDiscloseRemote: () => true }),
    { ok: false, reason: 'no_local_model' },
  )
  assert.deepEqual(
    selectReflectionModel({ mode: 'auto', models: [paidRemote, freeRemote], canDiscloseRemote: () => false }),
    { ok: false, reason: 'policy_denied' },
  )
  const autoFree = selectReflectionModel({
    mode: 'auto',
    models: [paidRemote, freeRemote],
    canDiscloseRemote: (dest) => dest === 'rem/free',
  })
  assert.equal(autoFree.ok, true)
  if (autoFree.ok) assert.equal(autoFree.destination, 'rem/free')

  assert.deepEqual(
    selectReflectionModel({
      mode: 'custom',
      customModel: 'rem/paid',
      models: [paidRemote],
      canDiscloseRemote: () => false,
    }),
    { ok: false, reason: 'policy_denied' },
  )
})

test('classifyCommandSignal normalizes commands and strips env secrets', () => {
  const sig = classifyCommandSignal('API_KEY=CANARY_SECRET pnpm vitest --run')
  assert.deepEqual(sig, {
    category: 'test-run',
    toolTag: 'runner:vitest',
    triggerTerms: ['test', 'tests', 'runner', 'vitest'],
  })
  assert.equal(classifyCommandSignal('echo hello'), undefined)
})

test('reflection worker avoids fabricating evidence on retry and respects generation drift', async () => {
  const scope = '11111111-1111-4111-8111-111111111111'
  const jobs = [
    {
      id: 'j1',
      scope,
      workKey: 'reflect:t1:test-run:runner:pytest',
      kind: 'reflect',
      payload: JSON.stringify({
        category: 'test-run',
        failedAttempt: 'runner:vitest',
        recoveryTool: 'runner:pytest',
        source: 'src-1',
        taskKey: 't1',
        triggerTerms: ['test', 'pytest'],
      }),
      status: 'queued',
      attempts: 0,
      maxAttempts: 3,
      leaseOwner: null,
      leaseExpiresAt: null,
      scopeGeneration: 1,
      lastErrorCode: null,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ]
  const evidence = new Set()
  const procs = new Map()
  let generation = 1

  const learning = {
    scopeGeneration: () => generation,
    isSourceExcluded: () => false,
    getSettings: () => ({
      scope,
      inferenceMode: 'offline',
      customModel: null,
      paused: false,
      localOnlyDisclosure: false,
      updatedAt: 0,
    }),
    claimNextJob: (_s, owner) => {
      const j = jobs.find((x) => (x.status === 'queued' || x.status === 'deferred') && x.attempts < x.maxAttempts)
      if (!j) return undefined
      j.status = 'leased'
      j.attempts += 1
      j.leaseOwner = owner
      return { ...j }
    },
    finishJob: (_s, id, _owner, upd) => {
      const j = jobs.find((x) => x.id === id)
      if (!j) return false
      j.status = upd.status
      j.lastErrorCode = upd.lastErrorCode ?? null
      return true
    },
    upsertProcedureWithEvidence: (input) => {
      const evKey = `${input.key}:${input.source}`
      if (!evidence.has(evKey)) {
        evidence.add(evKey)
        const prev = procs.get(input.key) ?? { verifiedTasks: 0, tasks: new Set() }
        prev.tasks.add(input.taskKey)
        prev.verifiedTasks = prev.tasks.size
        procs.set(input.key, prev)
      }
      return undefined
    },
  }

  const worker = createReflectionWorker({
    learning,
    scope,
    listCatalogModels: async () => [],
    canDiscloseRemote: () => false,
    isBusy: () => false,
    now: () => 2000,
  })

  const r1 = await worker.processPending({ maxJobs: 3 })
  assert.equal(r1.completed, 1)
  assert.equal(r1.modelCalls, 0)
  assert.equal(procs.get('recovery:test-run:runner:pytest').verifiedTasks, 1)

  // Simulate retry of same job/source -> verifiedTasks must stay 1
  jobs[0].status = 'deferred'
  const r2 = await worker.processPending({ maxJobs: 3 })
  assert.equal(r2.completed, 1)
  assert.equal(procs.get('recovery:test-run:runner:pytest').verifiedTasks, 1)

  // Generation drift -> job cancelled without touching procedures
  generation = 2
  jobs[0].status = 'queued'
  const r3 = await worker.processPending({ maxJobs: 3 })
  assert.equal(r3.cancelled, 1)
  assert.equal(jobs[0].status, 'cancelled')
})

test('selectProactiveLines deduplicates per task and skips non-active procedures', () => {
  const scope = '11111111-1111-4111-8111-111111111111'
  const notices = new Set()
  const procedures = [
    {
      id: 'p-cand',
      scope,
      key: 'k0',
      category: 'test-run',
      title: 'Candidate only',
      guidance: 'Should not surface yet.',
      triggerTerms: ['test'],
      applicability: 'project-default',
      status: 'candidate',
      confidence: 0.55,
      verifiedTasks: 1,
      reuseSuccesses: 1,
      reuseFailures: 0,
      lastVerifiedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: 'p-act',
      scope,
      key: 'k1',
      category: 'test-run',
      title: 'Use pytest',
      guidance: 'Run pytest instead of vitest in this repo.',
      triggerTerms: ['test', 'pytest'],
      applicability: 'project-default',
      status: 'active',
      confidence: 0.85,
      verifiedTasks: 2,
      reuseSuccesses: 2,
      reuseFailures: 0,
      lastVerifiedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ]
  const learning = {
    listProcedures: (_s, opts) => procedures.filter((p) => !opts?.statuses || opts.statuses.includes(p.status)),
    hasProactiveNotice: (_s, task, key) => notices.has(`${task}:${key}`),
    recordProactiveNotice: (_s, task, key) => notices.add(`${task}:${key}`),
  }

  const first = selectProactiveLines({ learning, scope, taskKey: 'task-1', queryTerms: ['test'], maxChars: 400 })
  assert.equal(first.length, 1)
  assert.ok(first[0].includes('[suggestion/procedure conf 0.85]'))

  const duplicate = selectProactiveLines({ learning, scope, taskKey: 'task-1', queryTerms: ['test'], maxChars: 400 })
  assert.equal(duplicate.length, 0)

  const newTask = selectProactiveLines({ learning, scope, taskKey: 'task-2', queryTerms: ['test'], maxChars: 400 })
  assert.equal(newTask.length, 1)
})

test('reflection worker enforces localOnlyDisclosure and defers cleanly on listCatalogModels error', async () => {
  const scope = '11111111-1111-4111-8111-111111111111'
  const jobs = [
    {
      id: 'j-remote',
      scope,
      workKey: 'reflect:t1:test-run:runner:pytest',
      kind: 'reflect',
      payload: JSON.stringify({
        category: 'test-run',
        failedAttempt: 'runner:vitest',
        recoveryTool: 'runner:pytest',
        source: 'src-1',
        taskKey: 't1',
        triggerTerms: ['test', 'pytest'],
      }),
      status: 'queued',
      attempts: 0,
      maxAttempts: 3,
      leaseOwner: null,
      leaseExpiresAt: null,
      scopeGeneration: 1,
      lastErrorCode: null,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ]

  let shouldThrowCatalog = false
  let modelCalled = false
  const learning = {
    scopeGeneration: () => 1,
    isSourceExcluded: () => false,
    getSettings: () => ({
      scope,
      inferenceMode: 'auto',
      customModel: null,
      paused: false,
      localOnlyDisclosure: true,
      updatedAt: 0,
    }),
    claimNextJob: (_s, owner) => {
      const j = jobs.find((x) => (x.status === 'queued' || x.status === 'deferred') && x.attempts < x.maxAttempts)
      if (!j) return undefined
      j.status = 'leased'
      j.attempts += 1
      j.leaseOwner = owner
      return { ...j }
    },
    finishJob: (_s, id, _owner, upd) => {
      const j = jobs.find((x) => x.id === id)
      if (!j) return false
      j.status = upd.status
      j.lastErrorCode = upd.lastErrorCode ?? null
      return true
    },
    upsertProcedureWithEvidence: () => undefined,
  }

  const worker = createReflectionWorker({
    learning,
    scope,
    listCatalogModels: async () => {
      if (shouldThrowCatalog) throw new Error('catalog offline')
      return [{ id: 'free', providerID: 'rem', enabled: true, isApprovedLocal: false, cost: [{ input: 0, output: 0 }] }]
    },
    canDiscloseRemote: () => true,
    generateText: async () => {
      modelCalled = true
      return '{}'
    },
    isBusy: () => false,
    now: () => 2000,
  })

  const rDenied = await worker.processPending({ maxJobs: 1 })
  assert.equal(rDenied.deferred, 1)
  assert.equal(modelCalled, false)
  assert.equal(jobs[0].status, 'deferred')
  assert.equal(jobs[0].lastErrorCode, 'policy_denied')

  shouldThrowCatalog = true
  const rCatalogErr = await worker.processPending({ maxJobs: 1 })
  assert.equal(rCatalogErr.deferred, 1)
  assert.equal(jobs[0].status, 'deferred')
  assert.equal(jobs[0].lastErrorCode, 'catalog_error')
})

test('createContextRetriever does not record proactive notice when retrieval aborts on drift', () => {
  const scope = '11111111-1111-4111-8111-111111111111'
  let recorded = 0
  let scopeRevCall = 0
  const retriever = createContextRetriever({
    privateStore: {
      scopeRevision: () => {
        scopeRevCall++
        return scopeRevCall <= 2 ? 'rev-1' : 'rev-2'
      },
      searchTerms: () => [],
      list: () => ({ items: [], total: 0 }),
    },
    grants: {
      policyRevision: () => 1,
      canDisclose: () => true,
    },
    learning: {
      learningRevision: () => '1',
      getSettings: () => ({ scope, inferenceMode: 'auto', customModel: null, paused: false, localOnlyDisclosure: false, updatedAt: 0 }),
      listProcedures: () => [
        {
          id: 'p1',
          scope,
          key: 'k1',
          category: 'test-run',
          title: 'Use pytest',
          guidance: 'Run pytest instead of vitest.',
          triggerTerms: ['test'],
          applicability: 'project-default',
          status: 'active',
          confidence: 0.9,
          verifiedTasks: 3,
          reuseSuccesses: 3,
          reuseFailures: 0,
          lastVerifiedAt: 1000,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      hasProactiveNotice: () => false,
      recordProactiveNotice: () => { recorded++ },
    },
  })

  const block = retriever.retrieveForChat({
    projectScope: scope,
    sessionId: 'sess-1',
    queryText: 'run test suite',
    destination: 'openai/gpt-5',
    isApprovedLocal: false,
  })
  assert.equal(block, undefined)
  assert.equal(recorded, 0)
})
