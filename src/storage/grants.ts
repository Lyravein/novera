import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isValidScope } from './scope.js'

export const DATA_CLASSES = ['global-guidance', 'project-fact', 'user-preference'] as const
export type DataClass = (typeof DATA_CLASSES)[number]

export const DISCLOSURE_PURPOSES = ['chat', 'reflection'] as const
export type DisclosurePurpose = (typeof DISCLOSURE_PURPOSES)[number]

export type DisclosureGrant = {
  id: string
  scope: string
  purpose: DisclosurePurpose
  destination: string
  dataClasses: DataClass[]
  historical: boolean
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
}

export type CreateGrantInput = {
  scope: string
  purpose: DisclosurePurpose
  destination: string
  dataClasses: readonly DataClass[]
  historical: boolean
  expiresAt?: number | null
}

type GrantRow = {
  id: string
  scope: string
  purpose: DisclosurePurpose
  destination: string
  data_classes: string
  historical: number
  created_at: number
  expires_at: number | null
  revoked_at: number | null
}

function toGrant(row: GrantRow): DisclosureGrant {
  let parsed: DataClass[] = []
  try {
    const raw = JSON.parse(row.data_classes)
    if (Array.isArray(raw)) {
      parsed = raw.filter((item): item is DataClass =>
        typeof item === 'string' && (DATA_CLASSES as readonly string[]).includes(item),
      )
    }
  } catch {
    parsed = []
  }
  return {
    id: row.id,
    scope: row.scope,
    purpose: row.purpose,
    destination: row.destination,
    dataClasses: parsed,
    historical: row.historical === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  }
}

export type GrantStore = ReturnType<typeof createGrantStore>

type DisclosureQuery = {
  scope: string
  purpose: DisclosurePurpose
  destination: string
  dataClass: DataClass
  historical?: boolean
  isApprovedLocal?: boolean
  nowMs?: number
}

export function createGrantStore(db: Database) {
  function assertScope(scope: string) {
    if (!isValidScope(scope)) throw new Error('Invalid scope')
  }

  function changeStamp(): string {
    const changes = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()?.n ?? -1
    const version = db.query<{ data_version: number }, []>('SELECT data_version FROM pragma_data_version').get()?.data_version ?? -1
    return `${changes}:${version}`
  }

  function policyRevision(scope: string): number {
    assertScope(scope)
    return db.query<{ revision: number }, [string]>(
      'SELECT revision FROM policy_revisions WHERE scope=?',
    ).get(scope)?.revision ?? 0
  }

  function bumpPolicyRevision(scope: string): number {
    assertScope(scope)
    db.run(
      'INSERT INTO policy_revisions(scope, revision) VALUES(?, 1) ON CONFLICT(scope) DO UPDATE SET revision=revision+1',
      [scope],
    )
    return policyRevision(scope)
  }

  function listActive(scope: string, nowMs = Date.now()): DisclosureGrant[] {
    assertScope(scope)
    const rows = db.query<GrantRow, [string, number]>(
      `SELECT id, scope, purpose, destination, data_classes, historical, created_at, expires_at, revoked_at
       FROM disclosure_grants
       WHERE scope=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC, id DESC LIMIT 50`,
    ).all(scope, nowMs)
    return rows.map(toGrant)
  }

  function get(scope: string, grantId: string): DisclosureGrant | undefined {
    assertScope(scope)
    const row = db.query<GrantRow, [string, string]>(
      `SELECT id, scope, purpose, destination, data_classes, historical, created_at, expires_at, revoked_at
       FROM disclosure_grants WHERE scope=? AND id=?`,
    ).get(scope, grantId)
    return row ? toGrant(row) : undefined
  }

  function create(input: CreateGrantInput, nowMs = Date.now()): DisclosureGrant {
    assertScope(input.scope)
    const id = randomUUID()
    const classes = [...new Set(input.dataClasses)]
    const expiresAt = input.expiresAt ?? null
    const historical = input.historical ? 1 : 0
    db.run(
      `INSERT INTO disclosure_grants(id, scope, purpose, destination, data_classes, historical, created_at, expires_at, revoked_at)
       VALUES(?,?,?,?,?,?,?,?,NULL)`,
      [id, input.scope, input.purpose, input.destination, JSON.stringify(classes), historical, nowMs, expiresAt],
    )
    bumpPolicyRevision(input.scope)
    return {
      id,
      scope: input.scope,
      purpose: input.purpose,
      destination: input.destination,
      dataClasses: classes,
      historical: input.historical,
      createdAt: nowMs,
      expiresAt,
      revokedAt: null,
    }
  }

  function revoke(scope: string, grantId: string, nowMs = Date.now()): boolean {
    assertScope(scope)
    const result = db.run(
      'UPDATE disclosure_grants SET revoked_at=? WHERE scope=? AND id=? AND revoked_at IS NULL',
      [nowMs, scope, grantId],
    )
    if (result.changes > 0) {
      bumpPolicyRevision(scope)
      return true
    }
    return false
  }

  function canDisclose(query: DisclosureQuery): boolean {
    if (!isValidScope(query.scope)) return false
    if (query.purpose === 'chat' && query.isApprovedLocal === true) return true
    const nowMs = query.nowMs ?? Date.now()
    const rows = db.query<GrantRow, [string, string, string, number]>(
      `SELECT id, scope, purpose, destination, data_classes, historical, created_at, expires_at, revoked_at
       FROM disclosure_grants
       WHERE scope=? AND purpose=? AND destination=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    ).all(query.scope, query.purpose, query.destination, nowMs)
    return rows.some((row) => {
      const grant = toGrant(row)
      if (!grant.dataClasses.includes(query.dataClass)) return false
      if (query.historical === true && !grant.historical) return false
      return true
    })
  }

  // Latest expiry among grants that currently satisfy the same query as canDisclose.
  // null means no expiry, undefined means no matching grant.
  function disclosureDeadline(query: DisclosureQuery): number | null | undefined {
    if (!isValidScope(query.scope)) return undefined
    if (query.purpose === 'chat' && query.isApprovedLocal === true) return null
    const nowMs = query.nowMs ?? Date.now()
    const rows = db.query<GrantRow, [string, string, string, number]>(
      `SELECT id, scope, purpose, destination, data_classes, historical, created_at, expires_at, revoked_at
       FROM disclosure_grants
       WHERE scope=? AND purpose=? AND destination=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    ).all(query.scope, query.purpose, query.destination, nowMs)
    let deadline: number | undefined
    for (const row of rows) {
      const grant = toGrant(row)
      if (!grant.dataClasses.includes(query.dataClass)) continue
      if (query.historical === true && !grant.historical) continue
      if (grant.expiresAt === null) return null
      deadline = deadline === undefined ? grant.expiresAt : Math.max(deadline, grant.expiresAt)
    }
    return deadline
  }

  return { policyRevision, bumpPolicyRevision, listActive, get, create, revoke, canDisclose, disclosureDeadline, changeStamp }
}
