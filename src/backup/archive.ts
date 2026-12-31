import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { validateMemoryBody } from '../privacy/filter.js'
import { TYPED_KEY_PATTERN } from '../storage/claims-store.js'
import { CLAIM_STATUSES, EPISTEMIC_CLASSES } from '../claims/state-machine.js'
import type { BackupStore, ExportedMemoryRecord, RestoreMode } from '../storage/backup-store.js'
import { isSafeOwnerFileStat, syncDirectorySafe } from '../storage/fs-guard.js'
import { MEMORY_KINDS, type MemoryKind } from '../storage/private-memory.js'
import { MAX_ARCHIVE_BYTES, readZip, writeZip } from './zip.js'

export const ArchiveFilename = z.string().regex(/^[a-zA-Z0-9._-]{1,120}\.zip$/)
const MAX_ARCHIVE_JSONL_LINES = 10_000
const MAX_ARCHIVE_PROJECTS = 16

const ArchiveManifest = z.strictObject({
  archiveVersion: z.literal(1),
  schemaVersion: z.number().int().min(1).max(4),
  createdAt: z.number().int().nonnegative(),
  scopeKind: z.enum(['project', 'global']),
  counts: z.strictObject({
    memories: z.number().int().nonnegative(),
    evidence: z.number().int().nonnegative(),
    projects: z.number().int().nonnegative(),
  }),
})

const SourceRef = z.strictObject({
  source: z.string().min(1).max(128),
  task: z.string().min(1).max(128),
})

const ArchiveMemoryLineV3 = z.strictObject({
  fact: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  body: z.string(),
  kind: z.enum(MEMORY_KINDS),
  origin: z.enum(['verified-project', 'explicit-user']),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  sources: z.array(SourceRef).max(64),
})

const ArchiveMemoryLineV4 = z.strictObject({
  fact: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  body: z.string(),
  kind: z.enum(MEMORY_KINDS),
  origin: z.enum(['verified-project', 'explicit-user']),
  epistemicClass: z.enum(EPISTEMIC_CLASSES),
  status: z.enum(CLAIM_STATUSES),
  typedKey: z.string().regex(TYPED_KEY_PATTERN).nullable(),
  userOverride: z.boolean(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  recordedAt: z.number().int().nonnegative(),
  validUntil: z.number().int().nullable(),
  lastVerifiedAt: z.number().int().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  sources: z.array(SourceRef).max(MAX_ARCHIVE_JSONL_LINES),
}).refine(rec => {
  if ((rec.origin === 'explicit-user') !== (rec.epistemicClass === 'user_asserted')) return false
  // V1-V3 identifiers were opaque, even when they started with "assert:".
  if (rec.typedKey && rec.fact.startsWith('assert:')) return rec.origin === 'explicit-user' && rec.fact === 'assert:' + rec.typedKey
  if (rec.fact === 'runner' || rec.fact === 'manager' || rec.typedKey !== null) return rec.typedKey === 'claim:' + rec.fact
  return true
})

const ArchiveProjectLine = z.strictObject({
  id: z.string().min(1).max(128),
  hostProjectId: z.string().min(1).max(256),
  canonicalRoot: z.string().min(1).max(1024),
  directory: z.string().min(1).max(1024),
})

const ArchiveEvidenceLine = z.strictObject({
  fact: z.string().min(1).max(128),
  source: z.string().min(1).max(128),
  task: z.string().min(1).max(128),
})

const ChecksumMap = z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/))

const REQUIRED_DATA_FILES = [
  'manifest.json',
  'projects/projects.json',
  'memory/memories.jsonl',
  'learning/evidence.jsonl',
] as const

const ALLOWED_ARCHIVE_FILES = new Set<string>([
  'checksums.json',
  ...REQUIRED_DATA_FILES,
])

export type BackupFileInfo = {
  name: string
  size: number
  mtimeMs: number
}

export type StagedRestore = {
  archiveName: string
  archiveSha256: string
  manifest: z.infer<typeof ArchiveManifest>
  records: ExportedMemoryRecord[]
  summaryCounts: {
    total: number
    toImport: number
    skippedExcluded: number
    skippedUncertain: number
    skippedDuplicate: number
    skippedFiltered: number
  }
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function listBackups(backupsDir: string): BackupFileInfo[] {
  let entries: string[]
  try {
    entries = readdirSync(backupsDir)
  } catch {
    return []
  }
  const items: BackupFileInfo[] = []
  for (const name of entries) {
    if (!ArchiveFilename.safeParse(name).success) continue
    try {
      const stat = lstatSync(join(backupsDir, name))
      if (!isSafeOwnerFileStat(stat) || stat.size > MAX_ARCHIVE_BYTES) {
        continue
      }
      items.push({ name, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) })
    } catch {
      continue
    }
  }
  items.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  return items.slice(0, 50)
}

export function readArchiveBytes(
  backupsDir: string,
  archiveName: string,
): { bytes: Buffer; sha256: string } | undefined {
  if (!ArchiveFilename.safeParse(archiveName).success) return undefined
  const fullPath = join(backupsDir, archiveName)
  try {
    const stat = lstatSync(fullPath)
    if (!isSafeOwnerFileStat(stat) || stat.size > MAX_ARCHIVE_BYTES) {
      return undefined
    }
    const bytes = readFileSync(fullPath)
    return { bytes, sha256: sha256Hex(bytes) }
  } catch {
    return undefined
  }
}

function formatStamp(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  )
}

export function exportScopeToZip(
  backupStore: BackupStore,
  scope: string,
  scopeKind: 'project' | 'global',
  nowMs = Date.now(),
): { archiveName: string; archiveSha256: string; counts: { memories: number; evidence: number; projects: number } } {
  const { memories, projects } = backupStore.exportScope(scope)
  if (projects.length > MAX_ARCHIVE_PROJECTS) {
    throw new Error('Too many projects for backup archive')
  }
  if (memories.length > MAX_ARCHIVE_JSONL_LINES) {
    throw new Error('Too many memories for backup archive')
  }
  for (const item of memories) {
    const checked = validateMemoryBody(item.body)
    if (!checked.ok) {
      throw new Error('Export blocked by privacy filter')
    }
  }

  const evidenceLines: Array<{ fact: string; source: string; task: string }> = []
  for (const item of memories) {
    for (const ref of item.sources) {
      evidenceLines.push({ fact: item.fact, source: ref.source, task: ref.task })
    }
  }
  if (evidenceLines.length > MAX_ARCHIVE_JSONL_LINES) {
    throw new Error('Too many evidence lines for backup archive')
  }

  const counts = {
    memories: memories.length,
    evidence: evidenceLines.length,
    projects: projects.length,
  }

  const manifestData = Buffer.from(
    JSON.stringify({
      archiveVersion: 1,
      schemaVersion: 4,
      createdAt: Math.trunc(nowMs),
      scopeKind,
      counts,
    }),
    'utf8',
  )
  const projectsData = Buffer.from(JSON.stringify(projects), 'utf8')
  const memoriesData = Buffer.from(
    memories.map((m) => JSON.stringify(m)).join('\n') + (memories.length ? '\n' : ''),
    'utf8',
  )
  const evidenceData = Buffer.from(
    evidenceLines.map((e) => JSON.stringify(e)).join('\n') + (evidenceLines.length ? '\n' : ''),
    'utf8',
  )

  const checksumsData = Buffer.from(
    JSON.stringify({
      'manifest.json': sha256Hex(manifestData),
      'projects/projects.json': sha256Hex(projectsData),
      'memory/memories.jsonl': sha256Hex(memoriesData),
      'learning/evidence.jsonl': sha256Hex(evidenceData),
    }),
    'utf8',
  )

  const zipBytes = writeZip([
    { name: 'manifest.json', data: manifestData },
    { name: 'checksums.json', data: checksumsData },
    { name: 'projects/projects.json', data: projectsData },
    { name: 'memory/memories.jsonl', data: memoriesData },
    { name: 'learning/evidence.jsonl', data: evidenceData },
  ])

  const dir = backupStore.backupsDir()
  const archiveName = `novera-backup-${formatStamp(nowMs)}-${randomBytes(4).toString('hex')}.zip`
  const target = join(dir, archiveName)
  const temp = `${target}.${randomBytes(4).toString('hex')}.partial`

  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, zipBytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temp, target)
    syncDirectorySafe(dir)
  } finally {
    rmSync(temp, { force: true })
  }

  return { archiveName, archiveSha256: sha256Hex(zipBytes), counts }
}

function parseJsonl<T>(buf: Buffer, schema: z.ZodType<T>): T[] {
  const text = buf.toString('utf8')
  if (!text.trim()) return []
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length > MAX_ARCHIVE_JSONL_LINES) throw new Error('Too many archive lines')
  return lines.map((line) => schema.parse(JSON.parse(line)))
}

export type StageOutcome =
  | { ok: true; staged: StagedRestore }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' }

export function stageRestoreArchive(
  backupStore: BackupStore,
  scope: string,
  archiveName: string,
  mode: RestoreMode,
  kinds?: readonly MemoryKind[],
): StageOutcome {
  const loaded = readArchiveBytes(backupStore.backupsDir(), archiveName)
  if (!loaded) return { ok: false, code: 'unavailable' }

  let entries: Map<string, Buffer>
  try {
    entries = readZip(loaded.bytes)
  } catch {
    return { ok: false, code: 'invalid' }
  }

  if (entries.size !== ALLOWED_ARCHIVE_FILES.size) {
    return { ok: false, code: 'invalid' }
  }
  for (const name of entries.keys()) {
    if (!ALLOWED_ARCHIVE_FILES.has(name)) return { ok: false, code: 'invalid' }
  }

  let checksums: Record<string, string>
  let manifest: z.infer<typeof ArchiveManifest>
  let projects: z.infer<typeof ArchiveProjectLine>[]
  let records: ExportedMemoryRecord[]
  let evidenceLines: z.infer<typeof ArchiveEvidenceLine>[]

  try {
    checksums = ChecksumMap.parse(JSON.parse(entries.get('checksums.json')!.toString('utf8')))
    const checksumKeys = Object.keys(checksums)
    if (checksumKeys.length !== REQUIRED_DATA_FILES.length) return { ok: false, code: 'invalid' }
    for (const file of REQUIRED_DATA_FILES) {
      const data = entries.get(file)
      if (!data || checksums[file] !== sha256Hex(data)) {
        return { ok: false, code: 'invalid' }
      }
    }

    manifest = ArchiveManifest.parse(JSON.parse(entries.get('manifest.json')!.toString('utf8')))
    projects = z.array(ArchiveProjectLine).max(MAX_ARCHIVE_PROJECTS).parse(JSON.parse(entries.get('projects/projects.json')!.toString('utf8')))
    const memorySchema = manifest.schemaVersion <= 3 ? ArchiveMemoryLineV3 : ArchiveMemoryLineV4
    records = parseJsonl(entries.get('memory/memories.jsonl')!, memorySchema).map((rec) => {
      if ('epistemicClass' in rec) return rec as ExportedMemoryRecord
      const legacy = rec as z.infer<typeof ArchiveMemoryLineV3>
      const epistemicClass = legacy.origin === 'explicit-user' ? 'user_asserted' : 'imported'
      return {
        ...legacy,
        epistemicClass,
        status: epistemicClass === 'user_asserted' ? 'active' : 'suspect',
        typedKey: legacy.fact === 'runner' || legacy.fact === 'manager' ? `claim:${legacy.fact}` : null,
        userOverride: false,
        fingerprint: null,
        recordedAt: legacy.createdAt,
        validUntil: null,
        lastVerifiedAt: null,
      }
    })
    evidenceLines = parseJsonl(entries.get('learning/evidence.jsonl')!, ArchiveEvidenceLine)
    if (manifest.schemaVersion === 4) {
      const facts = new Set<string>()
      const evidence = new Set(evidenceLines.map(e => JSON.stringify([e.fact, e.source, e.task])))
      if (evidence.size !== evidenceLines.length) return { ok: false, code: 'invalid' }
      for (const rec of records) {
        if (facts.has(rec.fact)) return { ok: false, code: 'invalid' }
        facts.add(rec.fact)
        for (const ref of rec.sources) {
          if (!evidence.delete(JSON.stringify([rec.fact, ref.source, ref.task]))) return { ok: false, code: 'invalid' }
        }
      }
      if (evidence.size) return { ok: false, code: 'invalid' }
    }

    if (
      manifest.counts.projects !== projects.length ||
      manifest.counts.memories !== records.length ||
      manifest.counts.evidence !== evidenceLines.length
    ) {
      return { ok: false, code: 'invalid' }
    }
  } catch {
    return { ok: false, code: 'invalid' }
  }

  for (const rec of records) {
    const checked = validateMemoryBody(rec.body)
    if (!checked.ok) {
      return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
    }
    rec.body = checked.body
  }

  const { facts, bodies } = backupStore.activeBodySet(scope)
  const seenFacts = new Set(facts)
  const seenBodies = new Set(bodies)
  let toImport = 0
  let skippedExcluded = 0
  let skippedUncertain = 0
  let skippedDuplicate = 0
  let skippedFiltered = 0

  for (const rec of records) {
    if (backupStore.hasExcludedSource(scope, rec.fact, rec.sources, rec.body)) {
      skippedExcluded++
      continue
    }
    if (rec.origin === 'verified-project' &&
        (rec.epistemicClass === 'verified_observation' || rec.epistemicClass === undefined) &&
        (rec.status ?? 'active') === 'active' && rec.sources.length === 0) {
      skippedUncertain++
      continue
    }
    if (mode === 'selective' && kinds && !kinds.includes(rec.kind)) {
      skippedFiltered++
      continue
    }
    const identity = JSON.stringify([rec.origin, rec.kind, rec.body])
    if (mode !== 'replace' && (seenFacts.has(rec.fact) || (!rec.typedKey && seenBodies.has(identity)))) {
      skippedDuplicate++
      continue
    }
    seenFacts.add(rec.fact)
    if (!rec.typedKey) seenBodies.add(identity)
    toImport++
  }

  return {
    ok: true,
    staged: {
      archiveName,
      archiveSha256: loaded.sha256,
      manifest,
      records,
      summaryCounts: {
        total: records.length,
        toImport,
        skippedExcluded,
        skippedUncertain,
        skippedDuplicate,
        skippedFiltered,
      },
    },
  }
}
