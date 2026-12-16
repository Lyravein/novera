import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  configureOperationalLog,
  hashSessionId,
  logDiagnostic,
  readOperationalLogState,
  recordLifecycleMarker,
  resetOperationalLogForTests,
  scrubOperationalLogs,
} from '../../dist/diagnostics/logger.js'

test('operational log rotates cleanly, enforces 0600, strips secrets/paths, and detects abnormal exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-opslog-'))
  const logDir = join(dir, 'logs')
  try {
    configureOperationalLog({ logDir, version: '0.1.3', maxFileBytes: 512, maxFiles: 2 })
    recordLifecycleMarker('startup', { pid: 1001 })
    const err = Object.assign(new Error('SECRET_PATH=/home/alice/.local/share/novera.db'), { code: 'EACCES' })
    logDiagnostic('lifecycle', 'event_stream_dead', err, { durationMs: 12, sessionId: 'sess-raw-123' })
    logDiagnostic('rpc', 'info_ping')

    const state1 = readOperationalLogState()
    assert.equal(state1.previousAbnormalExit, false)
    assert.equal(state1.lastDegraded?.component, 'lifecycle')
    assert.equal(state1.lastDegraded?.event, 'event_stream_dead')
    assert.equal(state1.lastDegraded?.errorCode, 'EACCES')
    assert.match(hashSessionId('sess-raw-123'), /^[0-9a-f]{16}$/)

    // Simulate restart without shutdown_clean
    recordLifecycleMarker('startup', { pid: 1002 })
    assert.equal(readOperationalLogState().previousAbnormalExit, true)

    recordLifecycleMarker('shutdown_clean', { pid: 1002 })
    recordLifecycleMarker('startup', { pid: 1003 })
    assert.equal(readOperationalLogState().previousAbnormalExit, false)

    // Force rotation beyond 512 bytes
    for (let i = 0; i < 20; i++) {
      logDiagnostic('storage', 'probe_tick', undefined, { counts: { iter: i } })
    }
    const files = readdirSync(logDir).filter((f) => f.startsWith('novera-ops'))
    assert.ok(files.length >= 1 && files.length <= 2)
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(logDir).mode & 0o777, 0o700)
    }
    for (const f of files) {
      const full = join(logDir, f)
      if (process.platform !== 'win32') {
        assert.equal(lstatSync(full).mode & 0o777, 0o600)
      }
      const raw = readFileSync(full, 'utf8')
      assert.equal(raw.includes('SECRET_PATH'), false)
      assert.equal(raw.includes('/home/alice'), false)
      assert.equal(raw.includes('sess-raw-123'), false)
    }

    // Scrub matching lines across rotated + active log files
    const scrubbed = scrubOperationalLogs('probe_tick')
    assert.ok(scrubbed > 0)
    for (const f of readdirSync(logDir).filter((name) => name.startsWith('novera-ops'))) {
      assert.equal(readFileSync(join(logDir, f), 'utf8').includes('probe_tick'), false)
    }

    // Symlink log directory fails closed without throwing
    const symDir = join(dir, 'sym-logs')
    symlinkSync(dir, symDir)
    configureOperationalLog({ logDir: symDir, version: '0.1.3' })
    assert.doesNotThrow(() => logDiagnostic('rpc', 'test_symlink'))
    assert.deepEqual(readOperationalLogState(), { entries: [], previousAbnormalExit: false })

    // Symlink log file fails closed without writing through target
    const fileDir = join(dir, 'file-sym-logs')
    const targetFile = join(dir, 'outside.txt')
    writeFileSync(targetFile, 'untouched\n')
    configureOperationalLog({ logDir: fileDir, version: '0.1.3' })
    recordLifecycleMarker('startup', { pid: 1004 })
    rmSync(join(fileDir, 'novera-ops.jsonl'))
    symlinkSync(targetFile, join(fileDir, 'novera-ops.jsonl'))
    assert.doesNotThrow(() => logDiagnostic('rpc', 'test_file_symlink'))
    assert.equal(readFileSync(targetFile, 'utf8'), 'untouched\n')
  } finally {
    resetOperationalLogForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readOperationalLogState skips unclosed startup markers belonging to the current live pid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novera-opslog-pid-'))
  try {
    const samePidDir = join(dir, 'same-pid')
    configureOperationalLog({ logDir: samePidDir, version: '0.1.3' })
    recordLifecycleMarker('startup', { pid: process.pid })
    recordLifecycleMarker('startup', { pid: process.pid })
    assert.equal(readOperationalLogState({ currentPid: process.pid }).previousAbnormalExit, false)

    const priorCrashDir = join(dir, 'prior-crash')
    configureOperationalLog({ logDir: priorCrashDir, version: '0.1.3' })
    recordLifecycleMarker('startup', { pid: 1001 })
    recordLifecycleMarker('startup', { pid: process.pid })
    recordLifecycleMarker('startup', { pid: process.pid })
    assert.equal(readOperationalLogState({ currentPid: process.pid }).previousAbnormalExit, true)

    recordLifecycleMarker('shutdown_clean', { pid: process.pid })
    recordLifecycleMarker('startup', { pid: process.pid })
    assert.equal(readOperationalLogState({ currentPid: process.pid }).previousAbnormalExit, false)
  } finally {
    resetOperationalLogForTests()
    rmSync(dir, { recursive: true, force: true })
  }
})
