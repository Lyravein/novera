import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  ensureOwnerDirectory,
  isSafeOwnerDirStat,
  isSafeOwnerFileStat,
  syncDirectorySafe,
} from '../storage/fs-guard.js'

export type DiagnosticComponent = 'storage' | 'lifecycle' | 'skills' | 'learning' | 'control' | 'rpc'

export type OperationalLogEntry = {
  ts: number
  version: string
  component: DiagnosticComponent
  event: string
  errorCode?: string
  durationMs?: number
  counts?: Record<string, number>
  sessionHash?: string
}

type OperationalLogConfig = {
  logDir: string
  version: string
  maxFileBytes: number
  maxFiles: number
}

const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/
const ACTIVE_LOG_FILE = 'novera-ops.jsonl'
const DEFAULT_MAX_FILE_BYTES = 512 * 1024
const DEFAULT_MAX_FILES = 2

const ALLOWED_COMPONENTS = new Set<DiagnosticComponent>([
  'storage',
  'lifecycle',
  'skills',
  'learning',
  'control',
  'rpc',
])

let activeConfig: OperationalLogConfig | undefined

function sanitizeCode(raw: string, fallback: string): string {
  const normalized = raw.trim().replace(/\s+/g, '_')
  return SAFE_CODE_RE.test(normalized) ? normalized : fallback
}

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const rec = error as { code?: unknown; name?: unknown }
  if (typeof rec.code === 'string' && SAFE_CODE_RE.test(rec.code)) return rec.code
  if (typeof rec.name === 'string' && SAFE_CODE_RE.test(rec.name)) return rec.name
  return undefined
}

function sanitizeCounts(counts?: Record<string, number>): Record<string, number> | undefined {
  if (!counts || typeof counts !== 'object') return undefined
  const clean: Record<string, number> = {}
  let hasAny = false
  for (const [key, value] of Object.entries(counts)) {
    if (!SAFE_CODE_RE.test(key)) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    clean[key] = value
    hasAny = true
  }
  return hasAny ? clean : undefined
}

function archiveFileName(index: number): string {
  return index === 0 ? ACTIVE_LOG_FILE : `novera-ops.${index}.jsonl`
}

function openSafeAppendFd(filePath: string, uid: number | undefined): number {
  const existing = lstatSync(filePath, { throwIfNoEntry: false })
  if (!existing) {
    const fd = openSync(filePath, 'wx', 0o600)
    try {
      const createdStat = fstatSync(fd)
      if (!isSafeOwnerFileStat(createdStat, { uid })) {
        throw new Error('Unsafe log file')
      }
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  if (!isSafeOwnerFileStat(existing, { uid })) {
    throw new Error('Unsafe log file')
  }
  const flags = constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(filePath, flags, 0o600)
  try {
    const openedStat = fstatSync(fd)
    if (!isSafeOwnerFileStat(openedStat, { uid })) {
      throw new Error('Unsafe log file')
    }
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function rotateOperationalLogs(config: OperationalLogConfig, uid: number | undefined): void {
  const activePath = join(config.logDir, ACTIVE_LOG_FILE)
  if (config.maxFiles <= 1) {
    rmSync(activePath, { force: true })
    return
  }

  for (let idx = config.maxFiles - 1; idx >= 1; idx--) {
    const src = join(config.logDir, archiveFileName(idx - 1))
    const dst = join(config.logDir, archiveFileName(idx))
    const srcStat = lstatSync(src, { throwIfNoEntry: false })
    if (!srcStat) continue
    if (!isSafeOwnerFileStat(srcStat, { uid })) {
      throw new Error('Unsafe log archive')
    }
    const dstStat = lstatSync(dst, { throwIfNoEntry: false })
    if (dstStat && !isSafeOwnerFileStat(dstStat, { uid })) {
      throw new Error('Unsafe log archive')
    }
    renameSync(src, dst)
  }
}

function appendOperationalEntry(entry: OperationalLogEntry): void {
  if (!activeConfig) return
  const line = `${JSON.stringify(entry)}\n`
  const lineBytes = Buffer.byteLength(line, 'utf8')
  const dirStat = ensureOwnerDirectory(activeConfig.logDir, 'Unsafe log directory')
  const activePath = join(activeConfig.logDir, ACTIVE_LOG_FILE)
  const existing = lstatSync(activePath, { throwIfNoEntry: false })
  if (existing) {
    if (!isSafeOwnerFileStat(existing, { uid: dirStat.uid })) {
      throw new Error('Unsafe log file')
    }
    if (existing.size > 0 && existing.size + lineBytes > activeConfig.maxFileBytes) {
      rotateOperationalLogs(activeConfig, dirStat.uid)
    }
  }

  const fd = openSafeAppendFd(activePath, dirStat.uid)
  try {
    writeSync(fd, line, undefined, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function parseOperationalLogEntry(line: string): OperationalLogEntry | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts)) return undefined
  if (typeof rec.version !== 'string' || !SAFE_CODE_RE.test(rec.version)) return undefined
  if (typeof rec.component !== 'string' || !ALLOWED_COMPONENTS.has(rec.component as DiagnosticComponent)) {
    return undefined
  }
  if (typeof rec.event !== 'string' || !SAFE_CODE_RE.test(rec.event)) return undefined

  const entry: OperationalLogEntry = {
    ts: rec.ts,
    version: rec.version,
    component: rec.component as DiagnosticComponent,
    event: rec.event,
  }
  if (typeof rec.errorCode === 'string' && SAFE_CODE_RE.test(rec.errorCode)) {
    entry.errorCode = rec.errorCode
  }
  if (typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
    entry.durationMs = rec.durationMs
  }
  if (rec.counts && typeof rec.counts === 'object' && !Array.isArray(rec.counts)) {
    const cleanCounts = sanitizeCounts(rec.counts as Record<string, number>)
    if (cleanCounts) entry.counts = cleanCounts
  }
  if (typeof rec.sessionHash === 'string' && /^[0-9a-f]{16}$/.test(rec.sessionHash)) {
    entry.sessionHash = rec.sessionHash
  }
  return entry
}

export function configureOperationalLog(opts: {
  logDir: string
  version: string
  maxFileBytes?: number
  maxFiles?: number
}): void {
  activeConfig = {
    logDir: opts.logDir,
    version: sanitizeCode(opts.version, 'unknown'),
    maxFileBytes: Math.max(128, Math.floor(opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)),
    maxFiles: Math.max(1, Math.floor(opts.maxFiles ?? DEFAULT_MAX_FILES)),
  }
}

export function resetOperationalLogForTests(): void {
  activeConfig = undefined
}

export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

/**
 * Emit a privacy-sanitized diagnostic log line and append an allowlisted JSONL entry.
 * Never logs error messages, file paths, or memory/user content.
 */
export function logDiagnostic(
  component: DiagnosticComponent,
  code: string,
  error?: unknown,
  meta?: { durationMs?: number; counts?: Record<string, number>; sessionId?: string },
): void {
  try {
    const safeComp = ALLOWED_COMPONENTS.has(component) ? component : 'unknown'
    const safeCode = sanitizeCode(code, 'error')
    const errCode = extractErrorCode(error)
    if (error !== undefined || !safeCode.startsWith('info_')) {
      const suffix = errCode ? ` (${errCode})` : ''
      console.error(`[novera] ${safeComp}: ${safeCode}${suffix}`)
    }

    if (!activeConfig || !ALLOWED_COMPONENTS.has(component)) return
    const entry: OperationalLogEntry = {
      ts: Date.now(),
      version: activeConfig.version,
      component,
      event: safeCode,
    }
    if (errCode) entry.errorCode = errCode
    if (typeof meta?.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs >= 0) {
      entry.durationMs = Math.round(meta.durationMs)
    }
    const cleanCounts = sanitizeCounts(meta?.counts)
    if (cleanCounts) entry.counts = cleanCounts
    if (typeof meta?.sessionId === 'string' && meta.sessionId.length > 0) {
      entry.sessionHash = hashSessionId(meta.sessionId)
    }

    appendOperationalEntry(entry)
  } catch {
    // Logging must never crash plugin lifecycle.
  }
}

export function recordLifecycleMarker(marker: 'startup' | 'shutdown_clean', meta?: { pid?: number }): void {
  try {
    if (!activeConfig) return
    const entry: OperationalLogEntry = {
      ts: Date.now(),
      version: activeConfig.version,
      component: 'lifecycle',
      event: marker,
    }
    if (typeof meta?.pid === 'number' && Number.isFinite(meta.pid)) {
      entry.counts = { pid: Math.floor(meta.pid) }
    }
    appendOperationalEntry(entry)
  } catch {
    // Lifecycle marker persistence must never crash plugin lifecycle.
  }
}

export function readOperationalLogState(options?: { currentPid?: number }): {
  entries: OperationalLogEntry[]
  lastDegraded?: { component: DiagnosticComponent; event: string; errorCode?: string; ts: number }
  previousAbnormalExit: boolean
} {
  if (!activeConfig) return { entries: [], previousAbnormalExit: false }
  try {
    const dirStat = lstatSync(activeConfig.logDir, { throwIfNoEntry: false })
    if (!dirStat || !isSafeOwnerDirStat(dirStat)) {
      return { entries: [], previousAbnormalExit: false }
    }

    const entries: OperationalLogEntry[] = []
    for (let idx = activeConfig.maxFiles - 1; idx >= 0; idx--) {
      const filePath = join(activeConfig.logDir, archiveFileName(idx))
      const stat = lstatSync(filePath, { throwIfNoEntry: false })
      if (!stat) continue
      if (!isSafeOwnerFileStat(stat, { uid: dirStat.uid })) {
        return { entries: [], previousAbnormalExit: false }
      }
      const content = readFileSync(filePath, 'utf8')
      for (const line of content.split('\n')) {
        if (!line.trim()) continue
        const parsed = parseOperationalLogEntry(line)
        if (parsed) entries.push(parsed)
      }
    }

    const currentPid = options?.currentPid ?? process.pid
    const lifecycleMarkers = entries.filter(
      (e) => e.component === 'lifecycle' && (e.event === 'startup' || e.event === 'shutdown_clean'),
    )
    let lastStartupIdx = -1
    for (let i = lifecycleMarkers.length - 1; i >= 0; i--) {
      if (lifecycleMarkers[i].event === 'startup') {
        lastStartupIdx = i
        break
      }
    }
    let checkIdx = lastStartupIdx - 1
    while (
      checkIdx >= 0 &&
      lifecycleMarkers[checkIdx].event === 'startup' &&
      lifecycleMarkers[checkIdx].counts?.pid === currentPid
    ) {
      checkIdx--
    }
    const previousAbnormalExit =
      checkIdx >= 0 && lifecycleMarkers[checkIdx].event !== 'shutdown_clean'

    let lastDegraded: { component: DiagnosticComponent; event: string; errorCode?: string; ts: number } | undefined
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.component === 'lifecycle' && (e.event === 'startup' || e.event === 'shutdown_clean')) continue
      if (e.event.startsWith('info_')) continue
      lastDegraded = {
        component: e.component,
        event: e.event,
        ...(e.errorCode ? { errorCode: e.errorCode } : {}),
        ts: e.ts,
      }
      break
    }

    return {
      entries,
      ...(lastDegraded ? { lastDegraded } : {}),
      previousAbnormalExit,
    }
  } catch {
    return { entries: [], previousAbnormalExit: false }
  }
}

export function scrubOperationalLogs(needle: string): number {
  if (!activeConfig || !needle) return 0
  try {
    const dirStat = lstatSync(activeConfig.logDir, { throwIfNoEntry: false })
    if (!dirStat || !isSafeOwnerDirStat(dirStat)) return 0

    let scrubbed = 0
    for (let idx = 0; idx < activeConfig.maxFiles; idx++) {
      const filePath = join(activeConfig.logDir, archiveFileName(idx))
      const stat = lstatSync(filePath, { throwIfNoEntry: false })
      if (!stat || !isSafeOwnerFileStat(stat, { uid: dirStat.uid })) continue

      const raw = readFileSync(filePath, 'utf8')
      const kept: string[] = []
      let fileMatched = 0
      for (const line of raw.split('\n')) {
        if (!line) continue
        if (line.includes(needle)) {
          fileMatched++
        } else {
          kept.push(line)
        }
      }
      if (fileMatched === 0) continue

      const tmpPath = `${filePath}.scrub.${process.pid}.tmp`
      rmSync(tmpPath, { force: true })
      const fd = openSync(tmpPath, 'wx', 0o600)
      try {
        const nextContent = kept.length > 0 ? `${kept.join('\n')}\n` : ''
        if (nextContent.length > 0) {
          writeSync(fd, nextContent, undefined, 'utf8')
        }
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmpPath, filePath)
      scrubbed += fileMatched
    }

    if (scrubbed > 0) {
      syncDirectorySafe(activeConfig.logDir)
    }
    return scrubbed
  } catch {
    return 0
  }
}
