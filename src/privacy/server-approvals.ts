import type { openStorage } from '../storage/index.js'
import { createApprovalService } from './approvals.js'

type ServerContext = Pick<Parameters<typeof createApprovalService>[0],
  'traceBuffer' | 'dataDir' | 'worktree' | 'getInstalledManualSkills' | 'onScopeMutated'>

export function createServerApprovals(storage: Awaited<ReturnType<typeof openStorage>>, context: ServerContext) {
  if (!storage.db || !storage.privateStore || !storage.grants) throw new Error('Storage unavailable')
  let skillsRoot: string | undefined
  try {
    skillsRoot = storage.skillsRootDir?.()
  } catch {
    skillsRoot = undefined
  }
  return createApprovalService({
    ...context,
    privateStore: storage.privateStore,
    db: storage.db,
    grants: storage.grants,
    backup: storage.backupStore,
    claims: storage.claims,
    continuity: storage.continuity,
    learning: storage.learning,
    skills: storage.skills,
    metrics: storage.metrics,
    skillsRootDir: storage.skillsRootDir,
    skillsRoot,
    listProjects: storage.listProjects,
    relinkScope: storage.relinkScope,
  })
}
