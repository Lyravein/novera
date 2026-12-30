import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { computeRepoFingerprint } from '../../dist/claims/fingerprint.js'
import { createClaimsStore } from '../../dist/storage/claims-store.js'
import { scopedMemory } from '../../dist/storage/memory.js'
import { createPrivateStore } from '../../dist/storage/private-memory.js'
import { createContextRetriever } from '../../dist/retrieval/context.js'
import { claimsDb, SCOPE } from './helpers/claims-db.mjs'

function repo(t, json = { packageManager: 'pnpm@9.0.0', scripts: { test: 'vitest run' } }) {
  const dir = mkdtempSync(join(tmpdir(), 'novera-fp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json))
  return dir
}
function observed(shim, value = 'vitest', fingerprint) {
  scopedMemory(shim)(SCOPE).prepare({ origin: 'verified-project', owner: SCOPE, source: randomUUID(),
    task: randomUUID(), revision: 1, facts: { runner: value }, ...(fingerprint ? { fingerprint } : {}) })()
}

test('fingerprints are deterministic, ignore excluded files, and infer only real test commands', t => {
  const dir = repo(t)
  writeFileSync(join(dir, '.env'), 'synthetic excluded content')
  const first = computeRepoFingerprint(dir)
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/)
  assert.deepEqual(first.inferredFacts, { runner: 'vitest', manager: 'pnpm' })
  assert.deepEqual(first.inspectedFiles, ['package.json'])
  writeFileSync(join(dir, '.env'), 'changed excluded content')
  assert.equal(computeRepoFingerprint(dir).fingerprint, first.fingerprint)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ packageManager: 'bun@1.2.0', scripts: { test: 'bun test' } }))
  const next = computeRepoFingerprint(dir)
  assert.notEqual(next.fingerprint, first.fingerprint)
  assert.deepEqual(next.inferredFacts, { runner: 'bun-test', manager: 'bun' })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo vitest' } }))
  assert.equal(computeRepoFingerprint(dir).inferredFacts.runner, undefined)
})

test('fixed allowlist supports Python, Rust and Go while ambiguous projects abstain', t => {
  const dir = repo(t, {})
  writeFileSync(join(dir, 'pyproject.toml'), '[tool.pytest.ini_options]\n')
  writeFileSync(join(dir, 'uv.lock'), 'synthetic lock')
  assert.deepEqual(computeRepoFingerprint(dir).inferredFacts, { runner: 'pytest', manager: 'uv' })
  writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname="demo"\n')
  const mixed = computeRepoFingerprint(dir)
  assert.equal(mixed.inferredFacts.runner, undefined)
  assert.equal(mixed.inferredFacts.manager, undefined)
  rmSync(join(dir, 'pyproject.toml')); rmSync(join(dir, 'uv.lock'))
  assert.deepEqual(computeRepoFingerprint(dir).inferredFacts, { runner: 'cargo-test', manager: 'cargo' })
  rmSync(join(dir, 'Cargo.toml'))
  writeFileSync(join(dir, 'go.mod'), 'module example.test/demo\n')
  assert.deepEqual(computeRepoFingerprint(dir).inferredFacts, { runner: 'go-test', manager: 'go' })
})

test('missing, oversized, malformed or symlinked manifests fail closed', t => {
  const dir = repo(t)
  rmSync(join(dir, 'package.json'))
  assert.throws(() => computeRepoFingerprint(dir))
  writeFileSync(join(dir, 'package.json'), 'x'.repeat(512 * 1024 + 1))
  assert.throws(() => computeRepoFingerprint(dir))
  writeFileSync(join(dir, 'package.json'), '{bad')
  assert.throws(() => computeRepoFingerprint(dir))
  rmSync(join(dir, 'package.json'))
  writeFileSync(join(dir, 'other.json'), '{}')
  symlinkSync(join(dir, 'other.json'), join(dir, 'package.json'))
  assert.throws(() => computeRepoFingerprint(dir))
})

test('drift, unavailable fingerprints, and manifest mismatches suppress observations without changing owner choices', t => {
  const { db, shim } = claimsDb(t)
  const dir = repo(t)
  const claims = createClaimsStore(db)
  const owner = createPrivateStore(shim)
  observed(shim)
  const first = computeRepoFingerprint(dir)
  assert.equal(claims.verifyScopeFingerprints(SCOPE, first, 1000).reverified, 1)
  assert.equal(owner.getByFact(SCOPE, 'runner').fingerprint, first.fingerprint)
  claims.verifyScopeFingerprints(SCOPE, undefined, 2000)
  assert.equal(owner.getByFact(SCOPE, 'runner').status, 'suspect')
  claims.verifyScopeFingerprints(SCOPE, first, 3000)
  assert.equal(owner.getByFact(SCOPE, 'runner').status, 'active')
  claims.assertStructuredClaim(SCOPE, { typedKey: 'claim:runner', value: 'vitest' })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }))
  const different = computeRepoFingerprint(dir)
  claims.verifyScopeFingerprints(SCOPE, different, 4000)
  assert.equal(owner.getByFact(SCOPE, 'runner').status, 'retired')
  assert.equal(owner.getByFact(SCOPE, 'assert:claim:runner').status, 'active')
})

test('stable verification and retrieval do not write, drift invalidates cached memory sources', t => {
  const { db, shim, raw } = claimsDb(t)
  const dir = repo(t)
  const result = computeRepoFingerprint(dir)
  const claims = createClaimsStore(db)
  observed(shim, 'vitest', result.fingerprint)
  const before = raw.prepare('SELECT total_changes() AS n').get().n
  claims.verifyScopeFingerprints(SCOPE, result)
  const retriever = createContextRetriever({ privateStore: createPrivateStore(shim), claims,
    grants: { policyRevision: () => 0, canDisclose: () => true } })
  assert.match(retriever.retrieveForChat({ projectScope: SCOPE, queryText: 'runner', destination: 'local/model', isApprovedLocal: true }), /vitest/)
  assert.equal(raw.prepare('SELECT total_changes() AS n').get().n, before)
  claims.verifyScopeFingerprints(SCOPE, undefined)
  assert.equal(retriever.retrieveForChat({ projectScope: SCOPE, queryText: 'runner', destination: 'local/model', isApprovedLocal: true }), undefined)
})

test('manual edits and imported timestamp bookkeeping survive manifest verification', t => {
  const { db, shim, raw } = claimsDb(t)
  const result = computeRepoFingerprint(repo(t))
  const claims = createClaimsStore(db)
  const owner = createPrivateStore(shim)
  observed(shim)
  raw.prepare("UPDATE memory_claims SET epistemic_class='imported',status='suspect'").run()
  raw.prepare("UPDATE memory_meta SET epistemic_class='imported',updated_at=12345").run()
  assert.equal(claims.verifyScopeFingerprints(SCOPE, result).reverified, 1)
  assert.equal(raw.prepare('SELECT updated_at FROM memory_meta').get().updated_at, 0)
  owner.edit(SCOPE, 'runner', 'runner: pytest')
  claims.verifyScopeFingerprints(SCOPE, result)
  const edited = owner.getByFact(SCOPE, 'runner')
  assert.equal(edited.body, 'runner: pytest')
  assert.equal(edited.userOverride, true)
})

test('adapter verifies at attach and session prompt, never inside context, and suppresses failed inspections', async t => {
  const { db, shim, raw } = claimsDb(t)
  const { attachLifecycleHooks } = await import('../../dist/adapters/opencode/lifecycle.js')
  const dir = repo(t)
  observed(shim)
  const claims = createClaimsStore(db)
  const verify = claims.verifyScopeFingerprints
  let checks = 0
  claims.verifyScopeFingerprints = (...args) => { checks++; return verify(...args) }
  const hooks = {}
  const ctx = { session: {
    hook: async (name, handler) => { hooks[name] = handler; return { async dispose() {} } },
    get: async () => ({ location: { directory: dir } }),
  }, tool: { hook: async (name, handler) => { hooks[name] = handler; return { async dispose() {} } } },
  provider: { get: async () => ({ settings: { baseURL: 'http://localhost' } }) } }
  const lifecycle = await attachLifecycleHooks({ ctx, scope: { id: SCOPE, directory: dir }, memory: scopedMemory(shim),
    privateStore: createPrivateStore(shim), claims, grants: { policyRevision: () => 0, canDisclose: () => true } })
  t.after(() => lifecycle.dispose())
  assert.equal(checks, 1)
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'active')
  await hooks.prompt({ sessionID: 's1', messageID: 'u1' })
  assert.equal(checks, 2)
  const before = raw.prepare('SELECT total_changes() AS n').get().n
  const event = { sessionID: 's1', system: [], model: { providerID: 'local', id: 'model' },
    messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'runner' }] }] }
  await hooks.context(event)
  assert.equal(checks, 2)
  assert.equal(raw.prepare('SELECT total_changes() AS n').get().n, before)
  rmSync(join(dir, 'package.json'))
  await hooks.prompt({ sessionID: 's2', messageID: 'u2' })
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'suspect')
  await hooks['execute.after']({ sessionID: 's2', id: 'probe', messageID: 'u2', tool: 'bash',
    input: { command: 'python -m pytest' }, status: 'completed', result: { metadata: { exit: 0 } } })
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').body, 'runner: pytest')
  assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'suspect')
})

test('manifest prose, comments and broken syntax never reverify suspect claims', t => {
  const { db, shim } = claimsDb(t)
  const dir = repo(t, {})
  const claims = createClaimsStore(db)
  observed(shim, 'pytest')
  claims.verifyScopeFingerprints(SCOPE, undefined)
  for (const description of [
    '[project]\ndescription = """\n[tool.pytest.ini_options]\n"""\n',
    "[project]\ndescription = '''\n[tool.pytest.ini_options]\n'''\n",
    '# [tool.pytest.ini_options]\n',
  ]) {
    writeFileSync(join(dir, 'pyproject.toml'), description)
    const result = computeRepoFingerprint(dir)
    assert.equal(result.inferredFacts.runner, undefined)
    claims.verifyScopeFingerprints(SCOPE, result)
    assert.equal(createPrivateStore(shim).getByFact(SCOPE, 'runner').status, 'suspect')
  }
  writeFileSync(join(dir, 'pyproject.toml'), 'description = "unterminated\n[tool.pytest.ini_options]\n')
  assert.throws(() => computeRepoFingerprint(dir))
  rmSync(join(dir, 'pyproject.toml'))
  writeFileSync(join(dir, 'Cargo.toml'), '[workspace.metadata]\ndescription = """\n[package]\n"""\n')
  assert.equal(computeRepoFingerprint(dir).inferredFacts.runner, undefined)
  rmSync(join(dir, 'Cargo.toml'))
  for (const content of ['/*\nmodule example.test/fake\n*/\n', '// module example.test/fake\n']) {
    writeFileSync(join(dir, 'go.mod'), content)
    assert.equal(computeRepoFingerprint(dir).inferredFacts.runner, undefined)
  }
  writeFileSync(join(dir, 'go.mod'), '/* unterminated\nmodule example.test/fake\n')
  assert.throws(() => computeRepoFingerprint(dir))
})


test('malformed unquoted TOML values and Go directive blocks fail closed', t => {
  const dir = repo(t, {})
  for (const text of ['description = unquoted\n[tool.pytest.ini_options]\n', 'description = true garbage\n[tool.pytest.ini_options]\n']) {
    writeFileSync(join(dir, 'pyproject.toml'), text)
    assert.throws(() => computeRepoFingerprint(dir))
  }
  rmSync(join(dir, 'pyproject.toml'))
  writeFileSync(join(dir, 'go.mod'), 'module example.test/demo\nrequire (\n')
  assert.throws(() => computeRepoFingerprint(dir))
})
