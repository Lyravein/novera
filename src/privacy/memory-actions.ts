import {
  exportScopeToZip,
  readArchiveBytes,
  stageRestoreArchive,
} from '../backup/archive.js'
import type { BackupStore, RestoreMode, RestoreResult } from '../storage/backup-store.js'
import type { SqliteDb } from '../storage/db.js'
import type {
  CreateGrantInput,
  DataClass,
  DisclosureGrant,
  DisclosurePurpose,
  GrantStore,
} from '../storage/grants.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { MemoryKind, PrivateMemoryItem, PrivateMemoryStore } from '../storage/private-memory.js'
import type { ProjectScopeSummary, RelinkResult } from '../storage/project-relink.js'
import {
  getLastPurgeAt,
  prepareArtifactPurge,
  purgeByContentScan,
  purgeByFactId,
  tryTruncateWal,
  type PurgeDeps,
  type PurgeSummary,
} from '../storage/purge.js'
import type { SkillStore } from '../storage/skill-store.js'
import { validateDestination, validateMemoryBody } from './filter.js'
import { TYPED_KEY_PATTERN, type ClaimsStore } from '../storage/claims-store.js'
import { parseExplicitDecision } from '../storage/manual-decisions.js'
import { GLOBAL_SCOPE, isValidScope } from '../storage/scope.js'

export type ScopeKind = 'project' | 'global'

export type MemoryApprovalAction =
  | { type: 'claim.assert'; scopeKind: 'project'; typedKey: string; value: string }
  | { type: 'claim.resolve'; scopeKind: 'project'; typedKey: string; resolution: 'keep_user' | 'accept_observed' }
  | { type: 'claim.unpin'; scopeKind: 'project'; typedKey: string }
  | { type: 'remember'; scopeKind: ScopeKind; allowGlobal?: boolean; kind: MemoryKind; body: string }
  | { type: 'edit'; scopeKind: ScopeKind; allowGlobal?: boolean; fact: string; body: string }
  | { type: 'forget'; scopeKind: ScopeKind; allowGlobal?: boolean; fact: string }
  | {
      type: 'grant.create'
      scopeKind: ScopeKind
      allowGlobal?: boolean
      purpose: DisclosurePurpose
      destination: string
      dataClasses: readonly DataClass[]
      historical: boolean
      expiresAt?: number | null
    }
  | { type: 'grant.revoke'; scopeKind: ScopeKind; allowGlobal?: boolean; grantId: string }
  | { type: 'backup.export'; scopeKind: ScopeKind; allowGlobal?: boolean }
  | {
      type: 'backup.restore'
      scopeKind: ScopeKind
      allowGlobal?: boolean
      archiveName: string
      mode: RestoreMode
      kinds?: readonly MemoryKind[]
    }
  | { type: 'project.relink'; scopeKind: 'project'; sourceScopeId: string }
  | { type: 'purge.artifacts'; scopeKind: 'project' }
  | { type: 'purge.content'; scopeKind: 'project'; query: string }

function resolveLastPurgeAt(deps: {
  db?: SqliteDb
  backup?: Pick<BackupStore, 'lastPurgeAt'>
  purge?: PurgeDeps
}): number | undefined {
  if (deps.db) return getLastPurgeAt(deps.db)
  if (deps.backup) return deps.backup.lastPurgeAt()
  if (deps.purge) return getLastPurgeAt(deps.purge.db)
  return undefined
}

function artifactLabel(artifact: { kind: 'snapshot' | 'backup'; name: string }): string {
  return artifact.kind === 'backup' ? `backups/${artifact.name}` : artifact.name
}

export function previewMemoryAction(deps: {
  claims?: ClaimsStore
  privateStore: Pick<PrivateMemoryStore, 'list' | 'getByFact'>
  grants: Pick<GrantStore, 'get'>
  backup?: BackupStore
  listProjects?: (currentScopeId: string) => ProjectScopeSummary[]
  dataDir?: string
  db?: SqliteDb
  purge?: PurgeDeps
  resolvedScope: string
  projectScope: string
  action: MemoryApprovalAction
}):
  | {
      ok: true
      normalizedAction: MemoryApprovalAction
      summary: string
      consequences: string
      archiveSha256?: string
      artifactRevision?: string
    }
  | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' } {
  const { privateStore, grants, backup, listProjects, dataDir, db, purge, resolvedScope, projectScope, action } = deps

  if (action.type === 'claim.assert' || action.type === 'claim.resolve' || action.type === 'claim.unpin') {
    if (!deps.claims || action.scopeKind !== 'project' || resolvedScope === GLOBAL_SCOPE || !isValidScope(resolvedScope)) {
      return { ok: false, code: 'unavailable' }
    }
    const key = action.typedKey
    if (!TYPED_KEY_PATTERN.test(key)) return { ok: false, code: 'invalid' }
    const label = key.slice(6)
    if (action.type === 'claim.assert') {
      const value = action.value.trim()
      const checked = validateMemoryBody(label + ': ' + value)
      if (!checked.ok) return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
      if (!value || /[\r\n]/.test(value) || ((label === 'runner' || label === 'manager') &&
          !parseExplicitDecision('decision', checked.body))) return { ok: false, code: 'invalid' }
      return { ok: true, normalizedAction: { ...action, value }, summary: 'Assert ' + checked.body,
        consequences: 'Updates the project assertion and clears any prior pin. Disagreements are withheld for review.' }
    }
    if (action.type === 'claim.unpin') {
      const owner = privateStore.getByFact(resolvedScope, 'assert:' + key)
      if (!owner?.userOverride || owner.typedKey !== key || owner.epistemicClass !== 'user_asserted') return { ok: false, code: 'unavailable' }
      return { ok: true, normalizedAction: action, summary: 'Unpin ' + owner.body,
        consequences: 'Allows conflicting observations to reopen review.' }
    }
    const { user: owner, probe: observed } = deps.claims.conflictChoices(resolvedScope, key)
    const keep = action.resolution === 'keep_user'
    if (!(keep ? owner : observed)) return { ok: false, code: 'unavailable' }
    return { ok: true, normalizedAction: action,
      summary: 'Owner: ' + (owner?.body ?? 'unavailable') + '\nObserved: ' + (observed?.body ?? 'unavailable'),
      consequences: keep ? 'Pin the owner choice and retire any conflicting observation.'
        : 'Accept the observation and retire any conflicting assertion.' }
  }

  if (action.type === 'remember') {
    const checked = validateMemoryBody(action.body)
    if (!checked.ok) {
      return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
    }
    return {
      ok: true,
      normalizedAction: { ...action, body: checked.body },
      summary: `Save ${action.kind} in ${action.scopeKind} scope`,
      consequences: 'Stores sanitized text in local SQLite and indexes it for scoped retrieval.',
    }
  }

  if (action.type === 'edit') {
    const checked = validateMemoryBody(action.body)
    if (!checked.ok) {
      return { ok: false, code: checked.reason === 'sensitive' ? 'rejected' : 'invalid' }
    }
    const existing = privateStore.getByFact(resolvedScope, action.fact)
    if (!existing) return { ok: false, code: 'unavailable' }
    return {
      ok: true,
      normalizedAction: { ...action, body: checked.body },
      summary: `Update memory ${action.fact} in ${action.scopeKind} scope`,
      consequences: 'Supersedes the previous revision and updates the FTS index atomically.',
    }
  }

  if (action.type === 'forget') {
    const existing = privateStore.getByFact(resolvedScope, action.fact)
    if (!existing) return { ok: false, code: 'unavailable' }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Forget memory ${action.fact} in ${action.scopeKind} scope`,
      consequences: 'Deletes all revisions, removes search entries, and blocks source re-import.',
    }
  }

  if (action.type === 'grant.create') {
    const destination = validateDestination(action.destination)
    if (!destination || action.dataClasses.length === 0) {
      return { ok: false, code: 'invalid' }
    }
    return {
      ok: true,
      normalizedAction: { ...action, destination },
      summary: `Grant ${action.purpose} disclosure to ${destination} (${action.scopeKind})`,
      consequences: action.historical
        ? 'Allows outbound disclosure including historical records until revoked or expired.'
        : 'Allows outbound disclosure for future eligible records until revoked or expired.',
    }
  }

  if (action.type === 'grant.revoke') {
    const existing = grants.get(resolvedScope, action.grantId)
    if (!existing || existing.revokedAt !== null) {
      return { ok: false, code: 'unavailable' }
    }
    return {
      ok: true,
      normalizedAction: action,
      summary: `Revoke ${existing.purpose} grant for ${existing.destination}`,
      consequences: 'Immediately blocks pending or future outbound disclosure under this grant.',
    }
  }

  if (action.type === 'backup.export') {
    if (!backup) return { ok: false, code: 'unavailable' }
    const { total } = privateStore.list(resolvedScope, { limit: 1, offset: 0 })
    return {
      ok: true,
      normalizedAction: action,
      summary: `Export ${total} ${action.scopeKind} memories to ZIP`,
      consequences: 'Writes a 0600 ZIP archive excluding grants, approvals, and secrets.',
    }
  }

  if (action.type === 'project.relink') {
    if (!listProjects) return { ok: false, code: 'unavailable' }
    const candidate = listProjects(projectScope).find((p) => p.id === action.sourceScopeId)
    if (!candidate) return { ok: false, code: 'unavailable' }
    const modeLabel = candidate.existsOnDisk ? 'Copy' : 'Move'
    return {
      ok: true,
      normalizedAction: action,
      summary: `${modeLabel} ${candidate.memoryCount} memories, ${candidate.procedureCount} procs, ${candidate.skillCount} skills`,
      consequences: candidate.existsOnDisk
        ? 'Copies memories, procedures, and skills into current project while keeping worktree checkpoints and grants separate.'
        : 'Moves memories, procedures, skills, open handoffs and unexpired session cards, then removes the orphan project.',
    }
  }

  if (action.type === 'purge.artifacts') {
    if (!dataDir) return { ok: false, code: 'unavailable' }
    const lastPurgeAt = resolveLastPurgeAt({ db, backup, purge })
    if (lastPurgeAt === undefined) return { ok: false, code: 'unavailable' }
    const { artifacts, revision } = prepareArtifactPurge(dataDir, lastPurgeAt)
    return {
      ok: true,
      normalizedAction: action,
      artifactRevision: revision,
      summary: `Purge ${artifacts.length} outdated local artifacts`,
      consequences: artifacts.length === 0
        ? 'No outdated snapshots or backups found.'
        : `Deletes ${artifacts.map(artifactLabel).join(', ')}.`,
    }
  }

  if (action.type === 'purge.content') {
    const query = action.query.trim()
    if (query.length === 0 || query.length > 200) return { ok: false, code: 'invalid' }
    return {
      ok: true,
      normalizedAction: { ...action, query },
      summary: `Purge matching content in ${action.scopeKind} scope`,
      consequences: 'Deletes matching memories, learning records, checkpoints, and skills and records content tombstones.',
    }
  }

  if (!backup) return { ok: false, code: 'unavailable' }
  const staged = stageRestoreArchive(
    backup,
    resolvedScope,
    action.archiveName,
    action.mode,
    action.kinds,
  )
  if (!staged.ok) return { ok: false, code: staged.code }
  const c = staged.staged.summaryCounts
  return {
    ok: true,
    normalizedAction: action,
    archiveSha256: staged.staged.archiveSha256,
    summary: `Restore ${c.toImport} memories (${action.mode}) into ${action.scopeKind} scope`,
    consequences: action.mode === 'replace'
      ? 'Takes pre-restore snapshot, replaces scope memories, preserves exclusions and grants.'
      : `Takes pre-restore snapshot, skips ${c.skippedExcluded} excluded and ${c.skippedDuplicate} duplicate items.`,
  }
}

export function commitMemoryAction(deps: {
  claims?: ClaimsStore
  afterCommit?: (fn: () => void) => void
  privateStore: Pick<PrivateMemoryStore, 'remember' | 'edit' | 'forget'>
  grants: Pick<GrantStore, 'create' | 'revoke'>
  backup?: BackupStore
  learning?: Pick<LearningStore, 'onScopeForget'>
  skills?: Pick<SkillStore, 'onScopeForget'>
  db?: SqliteDb
  dataDir?: string
  skillsRoot?: string
  purge?: PurgeDeps
  relinkScope?: (input: { fromScopeId: string; toScopeId: string; toWorktree: string; nowMs?: number }) => RelinkResult | undefined
  worktree?: string
  resolvedScope: string
  scopeKind: ScopeKind
  action: MemoryApprovalAction
  archiveSha256?: string
  artifactRevision?: string
  nowMs: number
}): {
  item?: PrivateMemoryItem
  grant?: DisclosureGrant
  forgotten?: boolean
  revoked?: boolean
  backup?: { archiveName: string; archiveSha256: string; counts: { memories: number; evidence: number; projects: number } }
  restored?: RestoreResult
  relink?: RelinkResult
  reloadSkills?: boolean
  purgedArtifacts?: { deleted: string[]; count: number }
  purgedContent?: PurgeSummary
} | null {
  const {
    privateStore,
    grants,
    backup,
    learning,
    skills,
    db,
    dataDir,
    skillsRoot,
    purge,
    relinkScope,
    worktree,
    resolvedScope,
    scopeKind,
    action,
    archiveSha256,
    afterCommit = (fn) => fn(),
    nowMs,
  } = deps

  if (action.type === 'claim.assert') {
    if (!deps.claims) return null
    deps.claims.assertStructuredClaim(resolvedScope, { typedKey: action.typedKey, value: action.value,
      kind: action.typedKey.startsWith('claim:pref:') ? 'preference' : 'decision' }, nowMs)
    return {}
  }
  if (action.type === 'claim.resolve') {
    return deps.claims?.resolveConflict(resolvedScope, action.typedKey, action.resolution) ? {} : null
  }
  if (action.type === 'claim.unpin') {
    return deps.claims?.unpinUserOverride(resolvedScope, action.typedKey) ? {} : null
  }
  if (action.type === 'remember') {
    const item = privateStore.remember(resolvedScope, { kind: action.kind, body: action.body }, nowMs)
    return { item }
  }
  if (action.type === 'edit') {
    const item = privateStore.edit(resolvedScope, action.fact, action.body, nowMs)
    if (!item) return null
    const activeDb = db ?? purge?.db
    if (activeDb) afterCommit(() => tryTruncateWal(activeDb))
    return { item }
  }
  if (action.type === 'forget') {
    const purgeDeps: PurgeDeps | undefined = deps.purge
      ? {
          ...deps.purge,
          privateStore: deps.purge.privateStore ?? (privateStore as PrivateMemoryStore),
          learning: deps.purge.learning ?? (learning as LearningStore | undefined),
          skills: deps.purge.skills ?? (skills as SkillStore | undefined),
        }
      : deps.db
        ? {
            db: deps.db,
            privateStore: privateStore as PrivateMemoryStore,
            learning: learning as LearningStore | undefined,
            skills: skills as SkillStore | undefined,
            skillsRoot: deps.skillsRoot,
          }
        : undefined
    if (purgeDeps) {
      const summary = purgeByFactId({ ...purgeDeps, afterCommit }, resolvedScope, action.fact, nowMs)
      if (summary.deletedMemories === 0) return null
      return { forgotten: true, reloadSkills: Boolean(skills) }
    }
    const forgotten = privateStore.forget(resolvedScope, action.fact)
    if (!forgotten) return null
    learning?.onScopeForget(resolvedScope, nowMs)
    const reloadSkills = skills?.onScopeForget(resolvedScope, nowMs) ?? false
    return { forgotten, reloadSkills }
  }
  if (action.type === 'grant.create') {
    const createInput: CreateGrantInput = {
      scope: resolvedScope,
      purpose: action.purpose,
      destination: action.destination,
      dataClasses: action.dataClasses,
      historical: action.historical,
      expiresAt: action.expiresAt,
    }
    const grant = grants.create(createInput, nowMs)
    return { grant }
  }
  if (action.type === 'grant.revoke') {
    const revoked = grants.revoke(resolvedScope, action.grantId, nowMs)
    if (!revoked) return null
    return { revoked }
  }
  if (action.type === 'project.relink') {
    if (!relinkScope || !worktree) throw new Error('Relink unavailable')
    const relink = relinkScope({
      fromScopeId: action.sourceScopeId,
      toScopeId: resolvedScope,
      toWorktree: worktree,
      nowMs,
    })
    if (!relink) return null
    return { relink, reloadSkills: relink.migratedSkills > 0 }
  }
  if (action.type === 'purge.artifacts') {
    if (!dataDir) throw new Error('Artifact purge unavailable')
    const lastPurgeAt = resolveLastPurgeAt({ db, backup, purge })
    if (lastPurgeAt === undefined) throw new Error('Artifact purge unavailable')
    const batch = prepareArtifactPurge(dataDir, lastPurgeAt)
    if (batch.revision !== deps.artifactRevision) return null
    const purgedArtifacts = { deleted: [] as string[], count: 0 }
    afterCommit(() => {
      purgedArtifacts.deleted = batch.purge().deleted
      purgedArtifacts.count = purgedArtifacts.deleted.length
    })
    return { purgedArtifacts }
  }
  if (action.type === 'purge.content') {
    const purgeDeps: PurgeDeps | undefined = purge
      ? {
          ...purge,
          privateStore: purge.privateStore ?? (privateStore as PrivateMemoryStore),
          learning: purge.learning ?? (learning as LearningStore | undefined),
          skills: purge.skills ?? (skills as SkillStore | undefined),
          skillsRoot: skillsRoot ?? purge.skillsRoot,
        }
      : db
        ? {
            db,
            privateStore: privateStore as PrivateMemoryStore,
            learning: learning as LearningStore | undefined,
            skills: skills as SkillStore | undefined,
            skillsRoot,
          }
        : undefined
    if (!purgeDeps) throw new Error('Purge unavailable')
    const query = action.query.trim()
    if (query.length === 0 || query.length > 200) throw new Error('Invalid purge query')
    const summary = purgeByContentScan({ ...purgeDeps, afterCommit }, resolvedScope, query, nowMs)
    return { purgedContent: summary, reloadSkills: summary.removedSkills > 0 }
  }
  if (action.type === 'backup.export') {
    if (!backup) throw new Error('Backup unavailable')
    const exported = exportScopeToZip(backup, resolvedScope, scopeKind, nowMs)
    return { backup: exported }
  }

  if (!backup || !archiveSha256) throw new Error('Backup unavailable')
  const currentFile = readArchiveBytes(backup.backupsDir(), action.archiveName)
  if (!currentFile || currentFile.sha256 !== archiveSha256) {
    return null
  }
  const staged = stageRestoreArchive(
    backup,
    resolvedScope,
    action.archiveName,
    action.mode,
    action.kinds,
  )
  if (!staged.ok || staged.staged.archiveSha256 !== archiveSha256) {
    return null
  }
  const restored = backup.applyRestore({
    scope: resolvedScope,
    mode: action.mode,
    kinds: action.kinds,
    records: staged.staged.records,
  })
  return { restored }
}
