import assert from 'node:assert/strict'
import { createHash, randomUUID as uuid } from 'node:crypto'
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readZip, writeZip } from '../node_modules/@lyravein/novera/dist/backup/zip.js'
import { connectLocalControl } from '../node_modules/@lyravein/novera/dist/control/client.js'
import { startLocalControlServer } from '../node_modules/@lyravein/novera/dist/control/server.js'
import { createApprovalService } from '../node_modules/@lyravein/novera/dist/privacy/approvals.js'
import { openStorage } from '../node_modules/@lyravein/novera/dist/storage/index.js'

function writePrivateZip(dir, name, bytes) {
  const target = join(dir, name)
  const fd = openSync(target, 'wx', 0o600)
  try {
    writeFileSync(fd, bytes)
  } finally {
    closeSync(fd)
  }
  return target
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export async function exerciseBackup() {
  const storage = await openStorage()
  assert.equal(storage.finding, 'ok')
  assert.ok(storage.backupStore && storage.privateStore && storage.grants && storage.resolveScope && storage.memory)

  const tempProjDir = mkdtempSync(join(tmpdir(), 'novera-bkp-'))
  const createdArchives = []
  const createdSnapshots = []
  const backupsDir = storage.backupStore.backupsDir()

  try {
    const scope = storage.resolveScope({ directory: tempProjDir, project: { id: 'bkp-proj', directory: tempProjDir } })
    assert.ok(scope)

    const approvals = createApprovalService({
      privateStore: storage.privateStore,
      grants: storage.grants,
      backup: storage.backupStore,
    })
    const server = await startLocalControlServer({
      approvals,
      projectScope: scope.id,
      directory: scope.directory,
    })

    try {
      const client = await connectLocalControl({
        directory: tempProjDir,
        serverInfo: { pid: process.pid, hostname: hostname(), urls: ['http://127.0.0.1:4096'] },
        argv: ['opencode'],
      })
      assert.ok(client)

      try {
        // Seed explicit memories (preference, decision, note) + Slice 1A observation + disclosure grant
        const addMem = async (kind, body) => {
          const p = await client.request('preview', { type: 'remember', scopeKind: 'project', kind, body })
          assert.equal(p.ok, true)
          const c = await client.request('commit', { planId: p.data.planId, planHash: p.data.planHash })
          assert.equal(c.ok, true)
          return c.data.item.fact
        }
        const prefFact = await addMem('preference', 'Prefer tabular test summaries')
        const decFact = await addMem('decision', 'Use strict TypeScript ESM')
        const noteFact = await addMem('note', 'Temporary migration note')

        const obs = {
          owner: scope.id,
          origin: 'verified-project',
          task: uuid(),
          source: uuid(),
          revision: 1,
          facts: { runner: 'vitest' },
        }
        assert.equal(storage.memory(scope.id).prepare(obs)(), true)

        const pg = await client.request('preview', {
          type: 'grant.create',
          scopeKind: 'project',
          purpose: 'reflection',
          destination: 'remote/bkp-dest',
          dataClasses: ['project-fact'],
          historical: false,
        })
        assert.equal(pg.ok, true)
        const cg = await client.request('commit', { planId: pg.data.planId, planHash: pg.data.planHash })
        assert.equal(cg.ok, true)

        // Export ZIP via preview -> commit
        const pExp = await client.request('preview', { type: 'backup.export', scopeKind: 'project' })
        assert.equal(pExp.ok, true)
        const cExp = await client.request('commit', { planId: pExp.data.planId, planHash: pExp.data.planHash })
        assert.equal(cExp.ok, true)
        const archiveName = cExp.data.backup.archiveName
        createdArchives.push(join(backupsDir, archiveName))

        assert.equal(lstatSync(backupsDir).mode & 0o777, 0o700)
        const zipPath = join(backupsDir, archiveName)
        assert.equal(lstatSync(zipPath).mode & 0o777, 0o600)

        const entries = readZip(readFileSync(zipPath))
        assert.deepEqual(
          [...entries.keys()].sort(),
          ['checksums.json', 'learning/evidence.jsonl', 'manifest.json', 'memory/memories.jsonl', 'projects/projects.json'],
        )
        const rawZipText = entries.get('memory/memories.jsonl').toString('utf8')
        assert.equal(rawZipText.includes('remote/bkp-dest'), false)

        // 1. Archive swap between preview and commit must fail with 'stale' and zero writes
        const pSwap = await client.request('preview', {
          type: 'backup.restore',
          scopeKind: 'project',
          archiveName,
          mode: 'merge',
        })
        assert.equal(pSwap.ok, true)
        const originalBytes = readFileSync(zipPath)
        const swapBytes = writeZip([
          { name: 'manifest.json', data: entries.get('manifest.json') },
          { name: 'checksums.json', data: entries.get('checksums.json') },
          { name: 'projects/projects.json', data: entries.get('projects/projects.json') },
          { name: 'memory/memories.jsonl', data: entries.get('memory/memories.jsonl') },
          { name: 'learning/evidence.jsonl', data: entries.get('learning/evidence.jsonl') },
        ])
        // Modify timestamp or manifest slightly? Write a different valid zip at same path:
        writeFileSync(zipPath, swapBytes)
        // Ensure sha changed if compression order differed; if identical, append a harmless comment? No, change manifest:
        if (sha256(swapBytes) === sha256(originalBytes)) {
          const m = JSON.parse(entries.get('manifest.json').toString('utf8'))
          m.createdAt += 1
          const mBuf = Buffer.from(JSON.stringify(m), 'utf8')
          const cObj = JSON.parse(entries.get('checksums.json').toString('utf8'))
          cObj['manifest.json'] = sha256(mBuf)
          writeFileSync(zipPath, writeZip([
            { name: 'manifest.json', data: mBuf },
            { name: 'checksums.json', data: Buffer.from(JSON.stringify(cObj), 'utf8') },
            { name: 'projects/projects.json', data: entries.get('projects/projects.json') },
            { name: 'memory/memories.jsonl', data: entries.get('memory/memories.jsonl') },
            { name: 'learning/evidence.jsonl', data: entries.get('learning/evidence.jsonl') },
          ]))
        }
        const cSwap = await client.request('commit', { planId: pSwap.data.planId, planHash: pSwap.data.planHash })
        assert.deepEqual(cSwap, { ok: false, code: 'stale' })
        writeFileSync(zipPath, originalBytes)

        // 2. Corrupt checksum, secret-containing archive, and extra file archive must be rejected
        const badChecksumZip = writeZip([
          { name: 'manifest.json', data: entries.get('manifest.json') },
          { name: 'checksums.json', data: Buffer.from(JSON.stringify({
            'manifest.json': '0'.repeat(64),
            'projects/projects.json': '0'.repeat(64),
            'memory/memories.jsonl': '0'.repeat(64),
            'learning/evidence.jsonl': '0'.repeat(64),
          }), 'utf8') },
          { name: 'projects/projects.json', data: entries.get('projects/projects.json') },
          { name: 'memory/memories.jsonl', data: entries.get('memory/memories.jsonl') },
          { name: 'learning/evidence.jsonl', data: entries.get('learning/evidence.jsonl') },
        ])
        createdArchives.push(writePrivateZip(backupsDir, 'bad-checksum.zip', badChecksumZip))
        assert.deepEqual(
          await client.request('preview', { type: 'backup.restore', scopeKind: 'project', archiveName: 'bad-checksum.zip', mode: 'merge' }),
          { ok: false, code: 'invalid' },
        )

        const extraFileZip = writeZip([
          ...([...entries.entries()].map(([name, data]) => ({ name, data }))),
          { name: 'grants.json', data: Buffer.from('[]', 'utf8') },
        ])
        createdArchives.push(writePrivateZip(backupsDir, 'extra-file.zip', extraFileZip))
        assert.deepEqual(
          await client.request('preview', { type: 'backup.restore', scopeKind: 'project', archiveName: 'extra-file.zip', mode: 'merge' }),
          { ok: false, code: 'invalid' },
        )

        const secretMem = Buffer.from(JSON.stringify({
          fact: 'mem:' + uuid(),
          revision: 1,
          body: 'Bearer sk_live_CANARY_BACKUP_999',
          kind: 'note',
          origin: 'explicit-user',
          createdAt: 1,
          updatedAt: 1,
          sources: [],
        }) + '\n', 'utf8')
        const secretManifest = Buffer.from(JSON.stringify({
          archiveVersion: 1,
          schemaVersion: 3,
          createdAt: 1,
          scopeKind: 'project',
          counts: { memories: 1, evidence: 0, projects: 0 },
        }), 'utf8')
        const secretProjects = Buffer.from('[]', 'utf8')
        const secretEv = Buffer.from('', 'utf8')
        const secretZip = writeZip([
          { name: 'manifest.json', data: secretManifest },
          { name: 'projects/projects.json', data: secretProjects },
          { name: 'memory/memories.jsonl', data: secretMem },
          { name: 'learning/evidence.jsonl', data: secretEv },
          { name: 'checksums.json', data: Buffer.from(JSON.stringify({
            'manifest.json': sha256(secretManifest),
            'projects/projects.json': sha256(secretProjects),
            'memory/memories.jsonl': sha256(secretMem),
            'learning/evidence.jsonl': sha256(secretEv),
          }), 'utf8') },
        ])
        createdArchives.push(writePrivateZip(backupsDir, 'secret-canary.zip', secretZip))
        assert.deepEqual(
          await client.request('preview', { type: 'backup.restore', scopeKind: 'project', archiveName: 'secret-canary.zip', mode: 'merge' }),
          { ok: false, code: 'rejected' },
        )

        // 3. Forget noteFact AND runner fact, then merge restore -> excluded items do NOT resurrect
        const pf1 = await client.request('preview', { type: 'forget', scopeKind: 'project', fact: noteFact })
        assert.equal(pf1.ok, true)
        assert.equal((await client.request('commit', { planId: pf1.data.planId, planHash: pf1.data.planHash })).ok, true)
        storage.memory(scope.id).forget('runner')

        const pMerge = await client.request('preview', { type: 'backup.restore', scopeKind: 'project', archiveName, mode: 'merge' })
        assert.equal(pMerge.ok, true)
        const cMerge = await client.request('commit', { planId: pMerge.data.planId, planHash: pMerge.data.planHash })
        assert.equal(cMerge.ok, true)
        assert.equal(cMerge.data.restored.skippedExcluded, 2)
        assert.equal(cMerge.data.restored.skippedDuplicate, 2)
        assert.equal(cMerge.data.restored.imported, 0)
        assert.equal(storage.privateStore.getByFact(scope.id, noteFact), undefined)
        assert.equal(storage.privateStore.getByFact(scope.id, 'runner'), undefined)
        createdSnapshots.push(join(backupsDir, '..', cMerge.data.restored.snapshotFile))

        // 4. Selective restore into a cleared scope imports only 'preference'
        const pfDec = await client.request('preview', { type: 'forget', scopeKind: 'project', fact: decFact })
        assert.equal(pfDec.ok, true)
        assert.equal((await client.request('commit', { planId: pfDec.data.planId, planHash: pfDec.data.planHash })).ok, true)
        // Replace with empty? No, test replace mode restores non-excluded items and preserves exclusions + grant!
        const pRep = await client.request('preview', { type: 'backup.restore', scopeKind: 'project', archiveName, mode: 'replace' })
        assert.equal(pRep.ok, true)
        const cRep = await client.request('commit', { planId: pRep.data.planId, planHash: pRep.data.planHash })
        assert.equal(cRep.ok, true)
        assert.equal(cRep.data.restored.skippedExcluded, 3) // noteFact, decFact, runner
        assert.equal(cRep.data.restored.imported, 1) // prefFact
        assert.ok(storage.privateStore.getByFact(scope.id, prefFact))
        assert.equal(storage.privateStore.getByFact(scope.id, noteFact), undefined)
        assert.equal(storage.grants.canDisclose({
          scope: scope.id,
          purpose: 'reflection',
          destination: 'remote/bkp-dest',
          dataClass: 'project-fact',
        }), true)
        createdSnapshots.push(join(backupsDir, '..', cRep.data.restored.snapshotFile))
        storage.privateStore.runImmediate(() => {
          storage.privateStore.forget(scope.id, prefFact)
        })
      } finally {
        client.close()
      }
    } finally {
      await server.close()
    }
  } finally {
    storage.close()
    for (const f of createdArchives) rmSync(f, { force: true })
    for (const s of createdSnapshots) rmSync(s, { force: true })
    rmSync(tempProjDir, { recursive: true, force: true })
  }
}
