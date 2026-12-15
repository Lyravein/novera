import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { startLocalControlServer } from '../../dist/control/server.js'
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
  assert.equal(PRIVATE_COMMANDS.size, 18)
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
