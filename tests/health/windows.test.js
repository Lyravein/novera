import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connectLocalControl } from '../../dist/control/client.js'
import { controlEndpoint, isNamedPipePath, isSocketName, pipePath } from '../../dist/control/paths.js'
import { ControlDescriptor } from '../../dist/control/protocol.js'
import { startLocalControlServer } from '../../dist/control/server.js'
import { formatDoctorSummary, getPlatformMatrix } from '../../dist/diagnostics/platform.js'
import {
  isSafeOwnerDirStat,
  isSafeOwnerFileStat,
  resolveControlRuntimeDirPath,
  resolveDataBaseDir,
  resolveDataDir,
  syncDirectorySafe,
} from '../../dist/storage/fs-guard.js'

test('win32 path resolution prefers LOCALAPPDATA and falls back to non-roaming USERPROFILE\\AppData\\Local', () => {
  const withLocal = resolveDataDir(
    {
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\alice',
    },
    'win32',
  )
  assert.equal(withLocal, 'C:\\Users\\alice\\AppData\\Local\\novera')

  const withUserProfile = resolveDataDir(
    {
      LOCALAPPDATA: 'relative\\path',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\alice',
    },
    'win32',
  )
  assert.equal(withUserProfile, 'C:\\Users\\alice\\AppData\\Local\\novera')

  assert.equal(resolveDataBaseDir({ APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, 'win32'), undefined)
  assert.equal(resolveDataBaseDir({}, 'win32'), undefined)
  assert.throws(() => resolveDataDir({}, 'win32'), /Unsupported data directory/)

  assert.equal(
    resolveControlRuntimeDirPath({ LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }, 'win32'),
    'C:\\Users\\alice\\AppData\\Local\\novera\\run',
  )
  assert.equal(
    resolveControlRuntimeDirPath({ USERPROFILE: 'C:\\Users\\alice' }, 'win32'),
    'C:\\Users\\alice\\AppData\\Local\\novera\\run',
  )
})

test('linux path resolution preserves XDG_DATA_HOME, XDG_RUNTIME_DIR, and HOME behavior', () => {
  assert.equal(
    resolveDataDir({ XDG_DATA_HOME: '/var/lib/alice', HOME: '/home/alice' }, 'linux'),
    '/var/lib/alice/novera',
  )
  assert.equal(
    resolveDataDir({ HOME: '/home/alice' }, 'linux'),
    '/home/alice/.local/share/novera',
  )
  assert.equal(
    resolveControlRuntimeDirPath({ XDG_RUNTIME_DIR: '/run/user/1000', HOME: '/home/alice' }, 'linux'),
    '/run/user/1000/novera',
  )
  assert.equal(
    resolveControlRuntimeDirPath({ XDG_DATA_HOME: '/data/alice', HOME: '/home/alice' }, 'linux'),
    '/data/alice/novera/run',
  )
  assert.equal(
    resolveControlRuntimeDirPath({ HOME: '/home/alice' }, 'linux'),
    '/home/alice/.local/share/novera/run',
  )
  assert.equal(resolveDataBaseDir({ HOME: '/Users/alice' }, 'darwin'), undefined)
})

test('permission guard enforces POSIX uid/mode on Linux and rejects symlinks/reparse points on Windows', () => {
  const dirStat = (overrides = {}) => ({
    isSymbolicLink: () => false,
    isDirectory: () => true,
    isFile: () => false,
    uid: 1000,
    mode: 0o40700,
    nlink: 2,
    ...overrides,
  })
  const fileStat = (overrides = {}) => ({
    isSymbolicLink: () => false,
    isDirectory: () => false,
    isFile: () => true,
    uid: 1000,
    mode: 0o100600,
    nlink: 1,
    ...overrides,
  })

  // Linux: strict uid + 0o077 mode checks
  assert.equal(isSafeOwnerDirStat(dirStat(), { platform: 'linux', uid: 1000 }), true)
  assert.equal(isSafeOwnerDirStat(dirStat({ mode: 0o40755 }), { platform: 'linux', uid: 1000 }), false)
  assert.equal(isSafeOwnerDirStat(dirStat({ uid: 1001 }), { platform: 'linux', uid: 1000 }), false)
  assert.equal(isSafeOwnerDirStat(dirStat({ isSymbolicLink: () => true }), { platform: 'linux', uid: 1000 }), false)

  assert.equal(isSafeOwnerFileStat(fileStat(), { platform: 'linux', uid: 1000 }), true)
  assert.equal(isSafeOwnerFileStat(fileStat({ mode: 0o100644 }), { platform: 'linux', uid: 1000 }), false)
  assert.equal(isSafeOwnerFileStat(fileStat({ uid: 0 }), { platform: 'linux', uid: 1000 }), false)
  assert.equal(isSafeOwnerFileStat(fileStat({ nlink: 2 }), { platform: 'linux', uid: 1000 }), false)
  assert.equal(isSafeOwnerFileStat(fileStat({ isSymbolicLink: () => true }), { platform: 'linux', uid: 1000 }), false)

  // Windows: permissive POSIX mode bits and missing uid are allowed, but symlinks/hardlinks still rejected
  assert.equal(isSafeOwnerDirStat(dirStat({ uid: 0, mode: 0o40777 }), { platform: 'win32', uid: undefined }), true)
  assert.equal(isSafeOwnerDirStat(dirStat({ isSymbolicLink: () => true }), { platform: 'win32' }), false)
  assert.equal(isSafeOwnerDirStat(dirStat({ isDirectory: () => false }), { platform: 'win32' }), false)

  assert.equal(isSafeOwnerFileStat(fileStat({ uid: 0, mode: 0o100666 }), { platform: 'win32', uid: undefined }), true)
  assert.equal(isSafeOwnerFileStat(fileStat({ isSymbolicLink: () => true }), { platform: 'win32' }), false)
  assert.equal(isSafeOwnerFileStat(fileStat({ nlink: 2 }), { platform: 'win32' }), false)
  assert.equal(isSafeOwnerFileStat(fileStat({ isFile: () => false }), { platform: 'win32' }), false)

  // Directory fsync is a safe no-op on Windows
  assert.doesNotThrow(() => syncDirectorySafe('C:\\nonexistent\\dir', 'win32'))
})

test('control endpoint and descriptor schema support Unix sockets and Windows named pipes', () => {
  const channelId = '0123456789abcdef'
  const winEp = controlEndpoint('C:\\Users\\alice\\AppData\\Local\\novera\\run', channelId, 'win32')
  assert.equal(winEp.isNamedPipe, true)
  assert.equal(winEp.endpoint, `\\\\.\\pipe\\novera-${channelId}`)
  assert.equal(winEp.descriptorSocket, pipePath(channelId))
  assert.equal(isNamedPipePath(winEp.descriptorSocket), true)
  assert.equal(isSocketName(winEp.descriptorSocket), false)

  const linuxEp = controlEndpoint('/run/user/1000/novera', channelId, 'linux')
  assert.equal(linuxEp.isNamedPipe, false)
  assert.equal(linuxEp.descriptorSocket, `n-${channelId}.sock`)
  assert.equal(isSocketName(linuxEp.descriptorSocket), true)
  assert.equal(isNamedPipePath(linuxEp.descriptorSocket), false)

  const token = 'a'.repeat(64)
  assert.equal(
    ControlDescriptor.safeParse({
      protocol: 1,
      pid: 1234,
      hostname: 'devbox',
      channelId,
      socket: winEp.descriptorSocket,
      directory: 'C:\\Users\\alice\\repo',
      token,
    }).success,
    true,
  )
  assert.equal(
    ControlDescriptor.safeParse({
      protocol: 1,
      pid: 1234,
      hostname: 'devbox',
      channelId,
      socket: '\\\\.\\pipe\\evil-other',
      directory: 'C:\\Users\\alice\\repo',
      token,
    }).success,
    false,
  )
})

test('doctor formatter reports platform, support level, and lock reasons without leaking paths', () => {
  const winMatrix = getPlatformMatrix('win32', 'x64')
  assert.equal(winMatrix.supportLevel, 'unverified')
  assert.equal(winMatrix.localIpcSupported, true)
  const winEntry = winMatrix.matrix.find((m) => m.target === 'win32-x64')
  assert.equal(winEntry?.support, 'unverified')

  const healthy = formatDoctorSummary(
    {
      finding: 'ok',
      controls: 'local-only',
      platform: 'linux-x64',
      supportLevel: 'verified',
      controlsReason: 'ok',
    },
    { localClientAvailable: true },
  )
  assert.equal(healthy, 'Novera: DB ready; local-only [linux-x64, verified]')

  const degraded = formatDoctorSummary(
    {
      finding: 'path unavailable',
      controls: 'locked',
      platform: 'win32-x64',
      supportLevel: 'unverified',
      controlsReason: 'storage-unavailable',
    },
    { localClientAvailable: false },
  )
  assert.equal(degraded, 'Novera: path unavailable; locked (storage-unavailable) [win32-x64, unverified]')

  const ipcLocked = formatDoctorSummary(
    {
      finding: 'ok',
      controls: 'local-only',
      platform: 'win32-x64',
      supportLevel: 'unverified',
      controlsReason: 'ok',
    },
    { localClientAvailable: false, clientReason: 'descriptor-unavailable' },
  )
  assert.equal(ipcLocked, 'Novera: DB ready; locked (descriptor-unavailable) [win32-x64, unverified]')
})

test('Windows named-pipe local control IPC authenticates valid tokens and fails closed on invalid tokens', {
  skip: process.platform !== 'win32',
}, async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'novera-win-ipc-'))
  const projectDir = join(tempRoot, 'project')
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = tempRoot

  const fakeApprovals = {
    registerChannel() {},
    revokeChannel() {},
    dispose() {},
    isAuthorized: () => true,
    readList: () => ({ ok: true, data: { items: [], total: 0 } }),
    readSearch: () => ({ ok: true, data: [] }),
    readGrants: () => ({ ok: true, data: [] }),
    readBackups: () => ({ ok: true, data: [] }),
    readCheckpoints: () => ({ ok: true, data: [] }),
    readBootstrap: () => ({ ok: true, data: {} }),
    readLearning: () => ({ ok: true, data: {} }),
    readSkills: () => ({ ok: true, data: {} }),
    readStats: () => ({ ok: true, data: {} }),
    readProjects: () => ({ ok: true, data: [] }),
    preview: () => ({ ok: false, code: 'unavailable' }),
    commit: () => ({ ok: false, code: 'unavailable' }),
    cancel: () => false,
  }

  let server
  try {
    const { mkdirSync, realpathSync } = await import('node:fs')
    mkdirSync(projectDir, { recursive: true })
    const canonical = realpathSync(projectDir)

    server = await startLocalControlServer({
      approvals: fakeApprovals,
      projectScope: '11111111-1111-4111-8111-111111111111',
      directory: canonical,
    })

    const client = await connectLocalControl({
      directory: canonical,
      serverInfo: {
        pid: process.pid,
        hostname: hostname(),
        urls: ['http://127.0.0.1:4096'],
      },
      argv: ['opencode'],
    })
    assert.ok(client, 'Expected Windows named-pipe control client to connect')

    const okRes = await client.request('read.list', { scopeKind: 'project', limit: 10, offset: 0 })
    assert.equal(okRes.ok, true)
    client.close()

    // Fail closed when PID is dead
    const deadClient = await connectLocalControl({
      directory: canonical,
      serverInfo: {
        pid: 99999999,
        hostname: hostname(),
        urls: ['http://127.0.0.1:4096'],
      },
      argv: ['opencode'],
    })
    assert.equal(deadClient, undefined)

    // Fail closed on wrong token sent directly to named pipe
    const { readFileSync } = await import('node:fs')
    const { controlRuntimeDir, descriptorPath } = await import('../../dist/control/paths.js')
    const desc = JSON.parse(readFileSync(descriptorPath(controlRuntimeDir(), process.pid, canonical), 'utf8'))
    assert.equal(isNamedPipePath(desc.socket), true)

    const badTokenResponse = await new Promise((resolve, reject) => {
      const sock = createConnection(desc.socket)
      let buf = ''
      sock.once('connect', () => {
        sock.write(JSON.stringify({
          id: 'bad-1',
          token: '0'.repeat(64),
          op: 'read.list',
          payload: { scopeKind: 'project' },
        }) + '\n')
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.includes('\n')) resolve(JSON.parse(buf.trim()))
      })
      sock.once('error', reject)
    })
    assert.equal(badTokenResponse.ok, false)
    assert.equal(badTokenResponse.code, 'unavailable')
  } finally {
    if (server) await server.close()
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocalAppData
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
