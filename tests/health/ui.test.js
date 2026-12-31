import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { connectLocalControl } from '../../dist/control/client.js'
import { startLocalControlServer } from '../../dist/control/server.js'
import { createApprovalService } from '../../dist/privacy/approvals.js'
import { isKnownCommand, isPrivateCommand, NOVERA_COMMANDS, PRIVATE_COMMANDS } from '../../dist/ui/commands.js'

const require = createRequire(import.meta.url)

function loadGuiBundle(captured) {
  const code = readFileSync(new URL('../../dist/gui-experimental.cjs', import.meta.url), 'utf8')
  const topLevelRequires = []
  const allowedExternals = new Set([
    'effect',
    '@opencode/plugin/gui',
    '@opencode/plugin/gui/main',
    '@opencode/plugin/rpc',
    '@opencode/schema/rpc',
    '@opencode/client',
    '@opencode/client/effect',
    'solid-js',
    'solid-js/web',
    'solid-js/store',
    '@opencode/plugin/gui/file',
    '@opencode/plugin/gui/review',
    '@opencode/plugin/gui/browser',
    '@opencode/client/solid',
  ])

  const schemaStub = {
    String: { kind: 'string' },
    Boolean: { kind: 'boolean' },
    Struct: (fields) => ({ kind: 'struct', fields }),
  }

  const fakeModules = {
    effect: { Schema: schemaStub },
    '@opencode/plugin/gui': {
      Plugin: { define: (def) => def },
      Ipc: { define: (spec) => ({ kind: 'ipc', id: spec.id, spec }) },
      Command: { kind: 'registry', id: 'command' },
      Panel: { kind: 'registry', id: 'panel' },
      MenuItem: { kind: 'registry', id: 'menu' },
      SettingsPage: { kind: 'registry', id: 'settings' },
      ComposerPill: { kind: 'registry', id: 'composer-pill' },
      Style: { kind: 'registry', id: 'style' },
      usePlugin: () => ({}),
    },
    '@opencode/plugin/rpc': {
      Rpc: { define: (spec) => spec },
    },
    'solid-js': {
      createSignal: (v) => [() => v, () => {}],
      createEffect: () => {},
      onCleanup: () => {},
      Show: () => null,
      For: () => null,
    },
    'solid-js/web': {
      template: () => () => null,
      insert: () => {},
      createComponent: () => null,
      delegateEvents: () => {},
    },
  }

  let evaluating = true
  const sandboxRequire = (id) => {
    if (evaluating) topLevelRequires.push(id)
    if (id in fakeModules) return fakeModules[id]
    if (!evaluating && id.startsWith('node:')) return require(id)
    if (id.startsWith('node:') || id === 'electron') {
      throw new Error(`Forbidden top-level require in GUI bundle: ${id}`)
    }
    return {}
  }

  const mod = { exports: {} }
  const fn = vm.runInThisContext(
    `(function(exports, require, module) {\n${code}\n})`,
    {
      filename: 'dist/gui-experimental.cjs',
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    },
  )
  fn(mod.exports, sandboxRequire, mod)
  evaluating = false

  for (const req of topLevelRequires) {
    assert.equal(allowedExternals.has(req), true, `Unexpected external require: ${req}`)
  }

  if (captured) captured.topLevelRequires = topLevelRequires
  return mod.exports.default
}

test('NOVERA_COMMANDS catalog covers help, panel, health, and all private commands', () => {
  const names = NOVERA_COMMANDS.map((c) => c.name)
  assert.equal(new Set(names).size, names.length)
  assert.equal(isKnownCommand('help'), true)
  assert.equal(isKnownCommand('panel'), true)
  assert.equal(isKnownCommand('status'), true)
  assert.equal(isKnownCommand('doctor'), true)
  assert.equal(isKnownCommand('recall'), false)
  assert.equal(isPrivateCommand('help'), false)
  assert.equal(isPrivateCommand('panel'), false)
  assert.equal(isPrivateCommand('why'), true)
  for (const name of ['claims', 'assert', 'cards']) assert.equal(isPrivateCommand(name), true)
  assert.equal(PRIVATE_COMMANDS.size, 23)
  for (const cmd of PRIVATE_COMMANDS) {
    assert.equal(isKnownCommand(cmd), true)
  }
})

test('dist/gui-experimental.cjs loads cleanly without top-level node or electron requires', () => {
  const captured = {}
  const plugin = loadGuiBundle(captured)
  assert.equal(typeof plugin.setup, 'function')
  assert.equal(typeof plugin.main, 'function')
  assert.ok(captured.topLevelRequires.includes('@opencode/plugin/gui'))
})

test('GUI main-process IPC bridge enforces sameMachine and proxies local control requests', async () => {
  if (process.platform !== 'linux') return

  const plugin = loadGuiBundle()
  let provided = null
  const dir = mkdtempSync(join(tmpdir(), 'novera-gui-test-'))
  const prevRuntime = process.env.XDG_RUNTIME_DIR
  process.env.XDG_RUNTIME_DIR = dir

  let httpServer
  let controlServer
  try {
    httpServer = createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ pid: process.pid, hostname: hostname(), urls: ['http://127.0.0.1:1'] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    controlServer = await startLocalControlServer({
      projectScope: 'proj-gui-test',
      directory: dir,
      approvals: {
        registerChannel: () => {},
        revokeChannel: () => {},
        readStats: () => ({ ok: true, data: { counts: { memories: 7 } } }),
        dispose: () => {},
      },
    })

    const endpoints = new Map([
      ['remote-1', { id: 'remote-1', url: baseUrl, headers: {}, sameMachine: false }],
      ['sidecar', { id: 'sidecar', url: baseUrl, headers: {}, sameMachine: true }],
    ])

    await plugin.main({
      serverEndpoints: { get: (id) => endpoints.get(id) },
      provide: (_token, impl) => {
        provided = impl
        return { changed: () => {}, emit: () => {}, dispose: () => {} }
      },
    })

    assert.ok(provided, 'Expected main setup to provide NoveraControlIpc')
    const caller = { signal: new AbortController().signal }

    const remoteProbe = await provided.probe({ serverId: 'remote-1', directory: dir }, caller)
    assert.deepEqual(remoteProbe, { available: false, reason: 'remote-or-non-sidecar' })

    const remoteReq = await provided.request(
      { serverId: 'remote-1', directory: dir, op: 'read.stats', payloadJson: '{"scopeKind":"project"}' },
      caller,
    )
    assert.equal(remoteReq.ok, false)
    assert.equal(remoteReq.code, 'unavailable')

    const localProbe = await provided.probe({ serverId: 'sidecar', directory: dir }, caller)
    assert.deepEqual(localProbe, { available: true, reason: 'local-only' })

    const localReq = await provided.request(
      { serverId: 'sidecar', directory: dir, op: 'read.stats', payloadJson: '{"scopeKind":"project"}' },
      caller,
    )
    assert.equal(localReq.ok, true)
    assert.equal(JSON.parse(localReq.dataJson).counts.memories, 7)
  } finally {
    await controlServer?.close()
    httpServer?.closeAllConnections?.()
    await new Promise((resolve) => (httpServer ? httpServer.close(resolve) : resolve()))
    if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = prevRuntime
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GUI main-process IPC pools connections for preview->commit, supports >64KB UTF-8 responses, and rejects relative XDG_RUNTIME_DIR', async () => {
  if (process.platform !== 'linux') return

  const plugin = loadGuiBundle()
  let provided = null
  const dir = mkdtempSync(join(tmpdir(), 'novera-gui-pool-'))
  const prevRuntime = process.env.XDG_RUNTIME_DIR
  process.env.XDG_RUNTIME_DIR = dir

  const items = new Map()
  let nextId = 1
  const largeBody = `Prefer concise diffs ${'日本語🚀'.repeat(6000)}`
  const approvals = createApprovalService({
    privateStore: {
      scopeRevision: () => `${items.size}`,
      list: () => ({ items: [...items.values()], total: items.size }),
      search: () => [],
      getByFact: (scope, fact) => items.get(`${scope}:${fact}`),
      remember: (scope, { kind, body }, nowMs) => {
        const rec = { id: nextId++, scope, fact: `mem:${nextId}`, revision: 1, body, kind, origin: 'explicit-user', createdAt: nowMs, updatedAt: nowMs }
        items.set(`${scope}:${rec.fact}`, rec)
        return rec
      },
      edit: () => undefined,
      forget: () => false,
      runImmediate: (fn) => fn(),
    },
    grants: {
      policyRevision: () => 0,
      listActive: () => [],
      get: () => undefined,
      create: () => { throw new Error('unused') },
      revoke: () => false,
    },
  })

  let httpServer
  let controlServer
  let localClient
  try {
    httpServer = createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ pid: process.pid, hostname: hostname(), urls: ['http://127.0.0.1:1'] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    controlServer = await startLocalControlServer({
      projectScope: '11111111-1111-4111-8111-111111111111',
      directory: dir,
      approvals,
    })

    const endpoints = new Map([
      ['sidecar', { id: 'sidecar', url: baseUrl, headers: {}, sameMachine: true }],
    ])
    await plugin.main({
      serverEndpoints: { get: (id) => endpoints.get(id) },
      provide: (_token, impl) => {
        provided = impl
        return { changed: () => {}, emit: () => {}, dispose: () => {} }
      },
    })

    const caller = { signal: new AbortController().signal }
    const prev = await provided.request(
      {
        serverId: 'sidecar',
        directory: dir,
        op: 'preview',
        payloadJson: JSON.stringify({ type: 'remember', scopeKind: 'project', kind: 'note', body: 'Persist across preview and commit' }),
      },
      caller,
    )
    assert.equal(prev.ok, true)
    const previewData = JSON.parse(prev.dataJson)

    const committed = await provided.request(
      {
        serverId: 'sidecar',
        directory: dir,
        op: 'commit',
        payloadJson: JSON.stringify({ planId: previewData.planId, planHash: previewData.planHash }),
      },
      caller,
    )
    assert.equal(committed.ok, true, `Expected commit to succeed, got ${committed.code}`)
    assert.equal(JSON.parse(committed.dataJson).committed, true)

    // Large (> 64KB) multi-byte UTF-8 response through both GUI bridge and control/client.ts
    items.set('large', {
      id: 999,
      scope: '11111111-1111-4111-8111-111111111111',
      fact: 'mem:large',
      revision: 1,
      body: largeBody,
      kind: 'note',
      origin: 'explicit-user',
      createdAt: 1000,
      updatedAt: 1000,
    })
    const largeGui = await provided.request(
      { serverId: 'sidecar', directory: dir, op: 'read.list', payloadJson: '{"scopeKind":"project","limit":50}' },
      caller,
    )
    assert.equal(largeGui.ok, true)
    assert.ok(Buffer.byteLength(largeGui.dataJson, 'utf8') > 65_536)
    assert.ok(JSON.parse(largeGui.dataJson).items.some((i) => i.body === largeBody))

    localClient = await connectLocalControl({
      directory: dir,
      serverInfo: { pid: process.pid, hostname: hostname(), urls: [baseUrl] },
      argv: ['opencode'],
    })
    assert.ok(localClient)
    const largeCli = await localClient.request('read.list', { scopeKind: 'project', limit: 50 })
    assert.equal(largeCli.ok, true)
    assert.ok(largeCli.data.items.some((i) => i.body === largeBody))

    // Relative XDG_RUNTIME_DIR must be rejected
    process.env.XDG_RUNTIME_DIR = 'relative/runtime/dir'
    const relProbe = await provided.probe({ serverId: 'sidecar', directory: dir }, caller)
    assert.deepEqual(relProbe, { available: false, reason: 'runtime-dir-invalid' })
  } finally {
    localClient?.close()
    await controlServer?.close()
    httpServer?.closeAllConnections?.()
    await new Promise((resolve) => (httpServer ? httpServer.close(resolve) : resolve()))
    if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = prevRuntime
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GUI desktop command handlers read backups, skills, bootstrap.step, and learning.reflect response contracts', async () => {
  const plugin = loadGuiBundle()
  const commands = new Map()
  const toasts = []
  const alerts = []
  const selects = []

  const responses = {
    'read.backups': { backups: [{ name: 'novera-backup-2026.zip', size: 2048, mtimeMs: 1000 }] },
    'read.projects': {
      projects: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          directory: '/tmp/old-proj',
          existsOnDisk: false,
          memoryCount: 3,
          procedureCount: 1,
          skillCount: 0,
        },
      ],
    },
    'read.skills': {
      settings: { evolutionMode: 'automatic' },
      skills: [{ skillId: 'novera-test', status: 'active', activeVersion: 2, latestVersion: { version: 3, status: 'draft' } }],
      companions: [],
    },
    'bootstrap.step': { status: 'idle', deferred: false, processedInBatch: 4, skippedInBatch: 1, importedInBatch: 2 },
    'learning.reflect': { processed: 3, completed: 2, deferred: 1, cancelled: 0, modelCalls: 1 },
  }

  const fakeCtx = {
    id: 'novera',
    signal: new AbortController().signal,
    add: (reg, spec) => {
      if (reg.id === 'command') commands.set(spec.id, spec)
    },
    sessions: {
      current: () => ({ id: 's-1', server: { id: 'srv', client: {} }, location: { directory: '/tmp/proj' } }),
      list: () => [],
    },
    main: () => ({
      probe: async () => ({ available: true, reason: 'local-only' }),
      request: async ({ op }) => ({ ok: true, code: 'ok', dataJson: JSON.stringify(responses[op] ?? {}) }),
    }),
    dialogs: {
      select: async (opts) => {
        selects.push(opts)
        if (opts.title === 'Local backups') return undefined
        if (opts.title === 'Relink from previous project scope') return opts.options[0].value
        if (opts.title.startsWith('Skills')) return 'skills'
        if (opts.title === 'Learned skills') return opts.options[0].value
        if (opts.title.startsWith('Historical import')) return 'step'
        return undefined
      },
      alert: async (opts) => { alerts.push(opts) },
      prompt: async () => undefined,
      confirm: async () => false,
    },
    toast: { show: (t) => toasts.push(t) },
    layout: { toggle: () => {}, open: () => {}, settings: () => {} },
    client: { rpc: () => ({}) },
  }

  plugin.setup(fakeCtx)
  const runCmd = commands.get('novera').run
  const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

  runCmd('backups')
  await flush()
  assert.equal(selects.at(-1).options[0].description, '2048 bytes')

  runCmd('skills')
  await flush()
  assert.ok(alerts.at(-1).description.includes('Latest: v3'))
  assert.equal(alerts.at(-1).description.includes('[object Object]'), false)

  runCmd('import')
  await flush()
  assert.equal(toasts.at(-1).title, 'Processed 4 session(s)')

  runCmd('reflect')
  await flush()
  assert.equal(toasts.at(-1).title, 'Reflected 3 job(s)')
  assert.equal(toasts.at(-1).description, 'Completed 2, deferred 1, cancelled 0')

  runCmd('relink')
  await flush()
  assert.equal(selects.at(-1).title, 'Relink from previous project scope')
  assert.ok(selects.at(-1).options[0].title.includes('[moved] /tmp/old-proj'))
})

test('desktop why stays on private project IPC and ignores replies from a previous session', async () => {
  for (const switched of [false, true]) {
    const commands = new Map(), requests = [], alerts = []
    let active = { id: 'one', location: { directory: '/synthetic' }, server: { id: 'local' } }
    const ctx = {
      signal: new AbortController().signal,
      sessions: { current: () => active },
      add(kind, item) { if (kind.id === 'command') commands.set(item.id, item) },
      dialogs: { select: async () => undefined, alert: async data => alerts.push(data.description) },
      main: () => ({ probe: async () => ({ available: true }), request: async input => {
        requests.push(input.op)
        if (switched) active = { ...active, id: 'two' }
        return { ok: true, dataJson: JSON.stringify({ events: [] }) }
      } }),
    }
    loadGuiBundle({}).setup(ctx)
    commands.get('novera').run('why')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(requests, ['read.admission'])
    assert.deepEqual(alerts, switched ? [] : ['No admission history'])
  }
})
