import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'

export const GLOBAL_SCOPE = 'global'

export type ScopeLocationInput = {
  directory?: string
  project?: {
    id?: string
    directory?: string
    canonical?: string
  }
}

export type ResolvedProjectScope = {
  id: string
  hostProjectId: string
  canonicalRoot: string
  directory: string
}

const uuidSchema = z.uuidv4()

export function isValidScope(scope: string): boolean {
  return scope === GLOBAL_SCOPE || uuidSchema.safeParse(scope).success
}

/**
 * Resolve an internal project UUID from host location metadata.
 * Ambiguous or unresolvable locations fail closed by returning undefined.
 */
export function resolveProjectScope(
  db: Database,
  location?: ScopeLocationInput,
): ResolvedProjectScope | undefined {
  const rawDir = location?.directory?.trim()
  const hostProjectId = location?.project?.id?.trim()
  if (!rawDir || !isAbsolute(rawDir) || !hostProjectId) return undefined

  const rawRoot = (location?.project?.canonical || location?.project?.directory || rawDir).trim()
  if (!isAbsolute(rawRoot)) return undefined

  let directory: string
  let canonicalRoot: string
  try {
    directory = realpathSync(rawDir)
    canonicalRoot = realpathSync(rawRoot)
  } catch {
    return undefined
  }

  return db.transaction(() => {
    const existing = db.query<{ id: string }, [string, string, string]>(
      'SELECT id FROM projects WHERE host_project_id=? AND canonical_root=? AND directory=?',
    ).get(hostProjectId, canonicalRoot, directory)
    if (existing) {
      return { id: existing.id, hostProjectId, canonicalRoot, directory }
    }
    const id = randomUUID()
    db.run(
      'INSERT INTO projects(id, host_project_id, canonical_root, directory, created_at) VALUES(?,?,?,?,unixepoch())',
      [id, hostProjectId, canonicalRoot, directory],
    )
    return { id, hostProjectId, canonicalRoot, directory }
  }).immediate()
}
