import { z } from 'zod'
import { ArchiveFilename } from '../backup/archive.js'
import { DATA_CLASSES, DISCLOSURE_PURPOSES } from '../storage/grants.js'
import { MEMORY_KINDS } from '../storage/private-memory.js'
import { TYPED_KEY_PATTERN } from '../storage/claims-store.js'
import { CLAIM_STATUSES } from '../claims/state-machine.js'

export const MAX_CONTROL_LINE_BYTES = 65_536
export const MAX_CONTROL_RESPONSE_BYTES = 2 * 1024 * 1024

export const ControlDescriptor = z.strictObject({
  protocol: z.literal(1),
  pid: z.number().int().positive(),
  hostname: z.string().min(1).max(255),
  channelId: z.string().regex(/^[0-9a-f]{16}$/),
  socket: z.string().regex(/^(?:n-[0-9a-f]{16}\.sock|\\\\\.\\pipe\\novera-[0-9a-f]{16})$/),
  directory: z.string().min(1),
  token: z.string().regex(/^[0-9a-f]{64}$/),
})
export type ControlDescriptor = z.infer<typeof ControlDescriptor>

const scopeKind = z.enum(['project', 'global'])

const claimTarget = { scopeKind: z.literal('project'), typedKey: z.string().regex(TYPED_KEY_PATTERN) }
const PreviewAction = z.discriminatedUnion('type', [
  z.strictObject({ ...claimTarget, type: z.literal('claim.assert'), value: z.string().trim().min(1).max(900) }),
  z.strictObject({ ...claimTarget, type: z.literal('claim.resolve'), resolution: z.enum(['keep_user', 'accept_observed']) }),
  z.strictObject({ ...claimTarget, type: z.literal('claim.unpin') }),
  z.strictObject({
    type: z.literal('remember'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    kind: z.enum(MEMORY_KINDS),
    body: z.string(),
  }),
  z.strictObject({
    type: z.literal('edit'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    fact: z.string().min(1).max(128),
    body: z.string(),
  }),
  z.strictObject({
    type: z.literal('forget'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    fact: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('grant.create'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    purpose: z.enum(DISCLOSURE_PURPOSES),
    destination: z.string().min(2).max(128),
    dataClasses: z.array(z.enum(DATA_CLASSES)).min(1).max(3),
    historical: z.boolean(),
    expiresAt: z.number().int().positive().nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('grant.revoke'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    grantId: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('backup.export'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('backup.restore'),
    scopeKind,
    allowGlobal: z.boolean().optional(),
    archiveName: ArchiveFilename,
    mode: z.enum(['merge', 'selective', 'replace']),
    kinds: z.array(z.enum(MEMORY_KINDS)).min(1).max(5).optional(),
  }),
  z.strictObject({
    type: z.literal('project.relink'),
    scopeKind: z.literal('project'),
    sourceScopeId: z.uuidv4(),
  }),
  z.strictObject({
    type: z.literal('purge.artifacts'),
    scopeKind: z.literal('project'),
  }),
  z.strictObject({
    type: z.literal('purge.content'),
    scopeKind: z.literal('project'),
    query: z.string().trim().min(1).max(200),
  }),
  z.strictObject({
    type: z.literal('checkpoint.save'),
    scopeKind: z.literal('project'),
    sessionId: z.string().min(1).max(128).optional(),
    status: z.enum(['open', 'interrupted', 'compacted']).optional(),
    goal: z.string().min(1).max(400),
    currentState: z.string().min(1).max(800),
    completedWork: z.array(z.string().max(240)).max(8).optional(),
    decisions: z.array(z.string().max(240)).max(8).optional(),
    blockers: z.array(z.string().max(240)).max(8).optional(),
    openTasks: z.array(z.string().max(240)).max(8).optional(),
    nextSteps: z.array(z.string().max(240)).max(8).optional(),
  }),
  z.strictObject({
    type: z.literal('checkpoint.resume'),
    scopeKind: z.literal('project'),
    checkpointId: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('checkpoint.complete'),
    scopeKind: z.literal('project'),
    checkpointId: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('bootstrap.start'),
    scopeKind: z.literal('project'),
    mode: z.enum(['recent', 'fresh', 'all']),
  }),
  z.strictObject({
    type: z.literal('bootstrap.pause'),
    scopeKind: z.literal('project'),
  }),
  z.strictObject({
    type: z.literal('bootstrap.resume'),
    scopeKind: z.literal('project'),
  }),
  z.strictObject({
    type: z.literal('settings.update'),
    scopeKind: z.literal('project'),
    inferenceMode: z.enum(['auto', 'custom', 'local', 'offline']).optional(),
    customModel: z.string().min(2).max(128).nullable().optional(),
    paused: z.boolean().optional(),
    localOnlyDisclosure: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('procedure.invalidate'),
    scopeKind: z.literal('project'),
    procedureId: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('retention.run'),
    scopeKind: z.literal('project'),
  }),
  z.strictObject({
    type: z.literal('skill.settings'),
    scopeKind: z.literal('project'),
    evolutionMode: z.enum(['automatic', 'semi-automatic', 'manual']),
  }),
  z.strictObject({
    type: z.literal('skill.save'),
    scopeKind: z.literal('project'),
    skillId: z.string().min(4).max(64),
    name: z.string().min(2).max(80),
    description: z.string().min(4).max(240),
    trigger: z.string().min(3).max(300),
    prerequisites: z.string().min(2).max(300),
    workflow: z.string().min(4).max(800),
    exceptions: z.string().min(2).max(300),
    verification: z.string().min(2).max(300),
    positiveExamples: z.array(z.string().min(2).max(240)).min(1).max(6),
    negativeExamples: z.array(z.string().min(2).max(240)).min(1).max(6),
    evidenceRefs: z.array(z.string().min(2).max(128)).max(16).optional(),
    sourceProcedureId: z.string().min(1).max(128).nullable().optional(),
    diffSummary: z.string().max(200).optional(),
  }),
  z.strictObject({
    type: z.literal('skill.promote'),
    scopeKind: z.literal('project'),
    skillId: z.string().min(4).max(64),
    version: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal('skill.rollback'),
    scopeKind: z.literal('project'),
    skillId: z.string().min(4).max(64),
    targetVersion: z.number().int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal('skill.disable'),
    scopeKind: z.literal('project'),
    skillId: z.string().min(4).max(64),
  }),
  z.strictObject({
    type: z.literal('skill.evaluate'),
    scopeKind: z.literal('project'),
    skillId: z.string().min(4).max(64),
    version: z.number().int().positive().optional(),
    source: z.string().min(1).max(128),
    outcome: z.enum(['passed', 'regressed']),
    note: z.string().min(1).max(240),
  }),
  z.strictObject({
    type: z.literal('skill.companion.save'),
    scopeKind: z.literal('project'),
    targetSkillId: z.string().min(1).max(128),
    guidance: z.string().min(4).max(400),
    triggerTerms: z.array(z.string().min(2).max(32)).max(12).optional(),
  }),
  z.strictObject({
    type: z.literal('skill.companion.revalidate'),
    scopeKind: z.literal('project'),
    targetSkillId: z.string().min(1).max(128),
  }),
])

const baseEnvelope = {
  id: z.string().min(1).max(64),
  token: z.string().regex(/^[0-9a-f]{64}$/),
}

export const ControlRequest = z.discriminatedUnion('op', [
  z.strictObject({
    ...baseEnvelope, op: z.literal('read.claims'),
    payload: z.strictObject({ scopeKind: z.literal('project'), limit: z.int().min(1).max(100).optional(),
      statuses: z.array(z.enum(CLAIM_STATUSES)).min(1).max(8).optional() }),
  }),
  z.strictObject({
    ...baseEnvelope, op: z.literal('read.session_cards'),
    payload: z.strictObject({ scopeKind: z.literal('project'), limit: z.int().min(1).max(50).optional(),
      query: z.string().trim().min(1).max(128).optional() }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.list'),
    payload: z.strictObject({
      scopeKind,
      allowGlobal: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).max(10_000).optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.search'),
    payload: z.strictObject({
      scopeKind,
      allowGlobal: z.boolean().optional(),
      query: z.string().min(1).max(128),
      limit: z.number().int().min(1).max(50).optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.grants'),
    payload: z.strictObject({
      scopeKind,
      allowGlobal: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.backups'),
    payload: z.strictObject({}),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.checkpoints'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
      includeCompleted: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.bootstrap'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('bootstrap.step'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
      maxSessions: z.number().int().min(1).max(10).optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.learning'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('learning.reflect'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
      maxJobs: z.number().int().min(1).max(5).optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.skills'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
      includeDisabled: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.admission'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
      limit: z.number().int().min(1).max(50).default(10),
      onlyAbstained: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.stats'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('read.projects'),
    payload: z.strictObject({
      scopeKind: z.literal('project'),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('preview'),
    payload: PreviewAction,
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('commit'),
    payload: z.strictObject({
      planId: z.string().min(1).max(128),
      planHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  }),
  z.strictObject({
    ...baseEnvelope,
    op: z.literal('cancel'),
    payload: z.strictObject({
      planId: z.string().min(1).max(128),
    }),
  }),
])
export type ControlRequest = z.infer<typeof ControlRequest>

export const ControlErrorCode = z.enum(['unavailable', 'invalid', 'rejected', 'stale'])

export const ControlResponse = z.discriminatedUnion('ok', [
  z.strictObject({
    id: z.string().min(1).max(64),
    ok: z.literal(true),
    data: z.unknown(),
  }),
  z.strictObject({
    id: z.string().min(1).max(64),
    ok: z.literal(false),
    code: ControlErrorCode,
  }),
])
export type ControlResponse = z.infer<typeof ControlResponse>
