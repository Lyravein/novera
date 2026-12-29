import { createHash } from 'node:crypto'

export function deriveOpaqueMemoryId(scope: string, fact: string, revision: number): string {
  const digest = createHash('sha256').update(`${scope}\0${fact}\0${revision}`).digest('hex')
  return 'm_' + digest.slice(0, 10)
}
