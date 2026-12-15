import assert from 'node:assert/strict'
import { lstatSync, realpathSync } from 'node:fs'
import { createConnection } from 'node:net'
import { hostname } from 'node:os'
import { connectLocalControl } from '../node_modules/@lyravein/novera/dist/control/client.js'
import { controlRuntimeDir, descriptorPath } from '../node_modules/@lyravein/novera/dist/control/paths.js'
import { startLocalControlServer } from '../node_modules/@lyravein/novera/dist/control/server.js'
import { createApprovalService } from '../node_modules/@lyravein/novera/dist/privacy/approvals.js'
import { openStorage } from '../node_modules/@lyravein/novera/dist/storage/index.js'

export async function exerciseControls(projectDir, otherDir) {
  const storage = await openStorage()
  assert.equal(storage.finding, 'ok')
  assert.ok(storage.privateStore && storage.grants && storage.resolveScope)

  const scopeA = storage.resolveScope({ directory: projectDir, project: { id: 'proj-a', directory: projectDir } })
  const scopeB = storage.resolveScope({ directory: otherDir, project: { id: 'proj-b', directory: otherDir } })
  assert.ok(scopeA && scopeB && scopeA.id !== scopeB.id)

  const approvals = createApprovalService({ privateStore: storage.privateStore, grants: storage.grants })
  const server = await startLocalControlServer({
    approvals,
    projectScope: scopeA.id,
    directory: scopeA.directory,
  })

  try {
    const runtimeDir = controlRuntimeDir()
    assert.equal(lstatSync(runtimeDir).mode & 0o777, 0o700)
    const descFile = descriptorPath(runtimeDir, process.pid, realpathSync(projectDir))
    assert.equal(lstatSync(descFile).mode & 0o777, 0o600)

    const client = await connectLocalControl({
      directory: projectDir,
      serverInfo: { pid: process.pid, hostname: hostname(), urls: ['http://127.0.0.1:4096'] },
      argv: ['opencode'],
    })
    assert.ok(client)

    try {
      // Invalid token over socket is rejected and dropped
      const rawDesc = JSON.parse(await (await import('node:fs/promises')).readFile(descFile, 'utf8'))
      const sockFile = `${runtimeDir}/${rawDesc.socket}`
      assert.equal(lstatSync(sockFile).mode & 0o777, 0o600)
      await new Promise((resolve) => {
        const bad = createConnection(sockFile, () => {
          bad.write(JSON.stringify({ id: 'bad-1', token: '0'.repeat(64), op: 'read.list', payload: { scopeKind: 'project' } }) + '\n')
        })
        let buf = ''
        bad.on('data', (c) => { buf += c.toString('utf8') })
        bad.on('close', () => {
          assert.match(buf, /"unavailable"/)
          resolve()
        })
      })

      // Secret rejection leaves zero persistence
      const rej1 = await client.request('preview', {
        type: 'remember', scopeKind: 'project', kind: 'note', body: 'Bearer sk-live-CANARY_SECRET_999',
      })
      assert.deepEqual(rej1, { ok: false, code: 'rejected' })
      const rej2 = await client.request('preview', {
        type: 'remember', scopeKind: 'project', kind: 'note', body: 'API_KEY=CANARY_ENV_SECRET_999',
      })
      assert.deepEqual(rej2, { ok: false, code: 'rejected' })

      // Remember -> preview -> commit -> list -> search -> edit -> forget
      const prevAdd = await client.request('preview', {
        type: 'remember', scopeKind: 'project', kind: 'preference', body: 'Use pnpm workspaces for monorepo',
      })
      assert.equal(prevAdd.ok, true)
      const commAdd = await client.request('commit', {
        planId: prevAdd.data.planId, planHash: prevAdd.data.planHash,
      })
      assert.equal(commAdd.ok, true)
      const fact = commAdd.data.item.fact

      const listed = await client.request('read.list', { scopeKind: 'project', limit: 10, offset: 0 })
      assert.equal(listed.ok, true)
      assert.equal(listed.data.items.some((i) => i.fact === fact), true)

      const searched = await client.request('read.search', { scopeKind: 'project', query: 'workspaces', limit: 10 })
      assert.equal(searched.ok, true)
      assert.equal(searched.data.items.length, 1)

      // Project B cannot see Project A memory
      assert.equal(storage.privateStore.list(scopeB.id, { limit: 10, offset: 0 }).total, 0)

      // Edit -> preview -> commit
      const prevEdit = await client.request('preview', {
        type: 'edit', scopeKind: 'project', fact, body: 'Use pnpm workspaces with frozen lockfile',
      })
      assert.equal(prevEdit.ok, true)
      const commEdit = await client.request('commit', {
        planId: prevEdit.data.planId, planHash: prevEdit.data.planHash,
      })
      assert.equal(commEdit.ok, true)
      assert.equal(commEdit.data.item.revision, 2)

      // Concurrent duplicate commits produce one effect
      const prevDup = await client.request('preview', {
        type: 'remember', scopeKind: 'project', kind: 'decision', body: 'Prefer SQLite WAL mode',
      })
      assert.equal(prevDup.ok, true)
      const [d1, d2] = await Promise.all([
        client.request('commit', { planId: prevDup.data.planId, planHash: prevDup.data.planHash }),
        client.request('commit', { planId: prevDup.data.planId, planHash: prevDup.data.planHash }),
      ])
      assert.equal(Number(d1.ok) + Number(d2.ok), 1)
      const secondFact = (d1.ok ? d1 : d2).data.item.fact

      // Forget -> preview -> commit removes record and FTS
      const prevForget = await client.request('preview', {
        type: 'forget', scopeKind: 'project', fact: secondFact,
      })
      assert.equal(prevForget.ok, true)
      const commForget = await client.request('commit', {
        planId: prevForget.data.planId, planHash: prevForget.data.planHash,
      })
      assert.equal(commForget.ok, true)
      assert.equal(storage.privateStore.search(scopeA.id, 'WAL', { limit: 10 }).length, 0)

      // Clean up first fact so DB stays clean before PTY tests
      const prevClean = await client.request('preview', { type: 'forget', scopeKind: 'project', fact })
      assert.equal((await client.request('commit', { planId: prevClean.data.planId, planHash: prevClean.data.planHash })).ok, true)

      // Disclosure grants: reflection only for project A + remote/dest-a
      const prevGrant = await client.request('preview', {
        type: 'grant.create',
        scopeKind: 'project',
        purpose: 'reflection',
        destination: 'remote/dest-a',
        dataClasses: ['project-fact'],
        historical: false,
      })
      assert.equal(prevGrant.ok, true)
      const commGrant = await client.request('commit', {
        planId: prevGrant.data.planId, planHash: prevGrant.data.planHash,
      })
      assert.equal(commGrant.ok, true)
      const grantId = commGrant.data.grant.id

      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'reflection', destination: 'remote/dest-a', dataClass: 'project-fact', historical: false,
      }), true)
      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'chat', destination: 'remote/dest-a', dataClass: 'project-fact',
      }), false)
      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'reflection', destination: 'remote/dest-a', dataClass: 'project-fact', historical: true,
      }), false)
      assert.equal(storage.grants.canDisclose({
        scope: scopeB.id, purpose: 'reflection', destination: 'remote/dest-a', dataClass: 'project-fact',
      }), false)
      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'reflection', destination: 'remote/dest-b', dataClass: 'project-fact',
      }), false)
      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'reflection', destination: 'remote/dest-a', dataClass: 'user-preference',
      }), false)

      // Revoke grant immediately blocks disclosure
      const prevRevoke = await client.request('preview', {
        type: 'grant.revoke', scopeKind: 'project', grantId,
      })
      assert.equal(prevRevoke.ok, true)
      assert.equal((await client.request('commit', { planId: prevRevoke.data.planId, planHash: prevRevoke.data.planHash })).ok, true)
      assert.equal(storage.grants.canDisclose({
        scope: scopeA.id, purpose: 'reflection', destination: 'remote/dest-a', dataClass: 'project-fact',
      }), false)
    } finally {
      client.close()
    }
  } finally {
    await server.close()
    storage.close()
  }
}
