import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { ensureOwnerDirectory, isSafeOwnerFileStat } from '../storage/fs-guard.js'
import { isValidScope } from '../storage/scope.js'
import { fingerprintContent, SKILL_ID_RE } from './validator.js'

function ensureOwnerDir(dir: string): void {
  ensureOwnerDirectory(dir, 'Unsafe skill directory')
}

function writeAtomicPrivate(targetFile: string, content: string): void {
  const partial = `${targetFile}.${randomBytes(4).toString('hex')}.partial`
  const fd = openSync(partial, 'wx', 0o600)
  try {
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(partial, targetFile)
  } finally {
    rmSync(partial, { force: true })
  }
}

export function publishedSkillPath(skillsRoot: string, scope: string, skillId: string): string {
  if (!isValidScope(scope) || !SKILL_ID_RE.test(skillId)) {
    throw new Error('Invalid skill path parameters')
  }
  return join(skillsRoot, 'learned', scope, skillId, 'SKILL.md')
}

export function stageSkillDraft(
  skillsRoot: string,
  scope: string,
  skillId: string,
  version: number,
  markdown: string,
): string {
  if (!isValidScope(scope) || !SKILL_ID_RE.test(skillId)) {
    throw new Error('Invalid skill draft parameters')
  }
  ensureOwnerDir(skillsRoot)
  const stagingRoot = join(skillsRoot, 'staging')
  ensureOwnerDir(stagingRoot)
  const scopeDir = join(stagingRoot, scope)
  ensureOwnerDir(scopeDir)
  const file = join(scopeDir, `${skillId}-v${version}.md`)
  writeAtomicPrivate(file, markdown)
  return file
}

export function publishSkillAtomically(
  skillsRoot: string,
  scope: string,
  skillId: string,
  markdown: string,
): string {
  if (!isValidScope(scope) || !SKILL_ID_RE.test(skillId)) {
    throw new Error('Invalid skill publish parameters')
  }
  ensureOwnerDir(skillsRoot)
  const learnedRoot = join(skillsRoot, 'learned')
  ensureOwnerDir(learnedRoot)
  const scopeDir = join(learnedRoot, scope)
  ensureOwnerDir(scopeDir)
  const skillDir = join(scopeDir, skillId)
  ensureOwnerDir(skillDir)
  const target = join(skillDir, 'SKILL.md')
  writeAtomicPrivate(target, markdown)
  return target
}

export function removePublishedSkill(skillsRoot: string, scope: string, skillId: string): void {
  if (!isValidScope(scope) || !SKILL_ID_RE.test(skillId)) return
  const skillDir = join(skillsRoot, 'learned', scope, skillId)
  rmSync(skillDir, { recursive: true, force: true })
}

function isRealDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath)
    return !stat.isSymbolicLink() && stat.isDirectory()
  } catch {
    return false
  }
}

export function removeStagedSkillFiles(skillsRoot: string, scope: string, skillId?: string): number {
  if (!isValidScope(scope)) return 0
  if (skillId !== undefined && !SKILL_ID_RE.test(skillId)) return 0
  const stagingRoot = join(skillsRoot, 'staging')
  if (!isRealDir(skillsRoot) || !isRealDir(stagingRoot)) return 0
  const scopeDir = join(stagingRoot, scope)
  if (!isRealDir(scopeDir)) return 0

  let entries: string[]
  try {
    entries = readdirSync(scopeDir)
  } catch {
    return 0
  }
  const draftName = skillId === undefined
    ? undefined
    : new RegExp(`^${skillId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-v\\d+\\.md$`)
  let removed = 0
  for (const name of entries) {
    if (!name.endsWith('.md')) continue
    if (draftName && !draftName.test(name)) continue
    const filePath = join(scopeDir, name)
    let stat
    try {
      stat = lstatSync(filePath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue
    try {
      rmSync(filePath, { force: true })
      removed++
    } catch {
      // Ignore ENOENT races; vanished files need no reporting.
    }
  }
  return removed
}

/**
 * Reconcile disk directories with SQLite authoritative active skills,
 * cleaning partial writes, removing disabled skills, and repairing mismatches.
 */
export function reconcilePublishedSkills(
  skillsRoot: string,
  scope: string,
  activeSkills: ReadonlyArray<{ skillId: string; content: string; contentHash: string }>,
): void {
  if (!isValidScope(scope)) return
  ensureOwnerDir(skillsRoot)

  const stagingDir = join(skillsRoot, 'staging', scope)
  if (existsSync(stagingDir)) {
    for (const entry of readdirSync(stagingDir)) {
      if (entry.endsWith('.partial')) {
        rmSync(join(stagingDir, entry), { force: true })
      }
    }
  }

  const learnedRoot = join(skillsRoot, 'learned')
  ensureOwnerDir(learnedRoot)
  const scopeDir = join(learnedRoot, scope)
  ensureOwnerDir(scopeDir)

  const activeMap = new Map(activeSkills.map((s) => [s.skillId, s]))
  for (const entry of readdirSync(scopeDir)) {
    if (!activeMap.has(entry)) {
      rmSync(join(scopeDir, entry), { recursive: true, force: true })
    }
  }

  for (const active of activeSkills) {
    const file = publishedSkillPath(skillsRoot, scope, active.skillId)
    let matches = false
    if (existsSync(file)) {
      try {
        const stat = lstatSync(file)
        if (isSafeOwnerFileStat(stat)) {
          matches = fingerprintContent(readFileSync(file, 'utf8')) === active.contentHash
        }
      } catch {
        matches = false
      }
    }
    if (!matches) {
      publishSkillAtomically(skillsRoot, scope, active.skillId, active.content)
    }
  }
}
