import type { InferenceMode } from '../storage/learning-store.js'

export type CatalogModelCost = {
  input: number
  output: number
  cache?: {
    read?: number
    write?: number
  }
}

export type CatalogModelInfo = {
  id: string
  modelID?: string
  providerID: string
  enabled: boolean
  isApprovedLocal: boolean
  cost?: readonly CatalogModelCost[]
}

export type ModelSelectionResult =
  | { ok: true; model: CatalogModelInfo; destination: string }
  | { ok: false; reason: 'offline' | 'no_local_model' | 'policy_denied' | 'no_eligible_model' }

function isZeroCostTier(tier: CatalogModelCost): boolean {
  const cacheRead = tier.cache?.read ?? 0
  const cacheWrite = tier.cache?.write ?? 0
  return tier.input === 0 && tier.output === 0 && cacheRead === 0 && cacheWrite === 0
}

/**
 * Unknown or empty cost metadata is never treated as free.
 */
export function isVerifiedFreeModel(model: Pick<CatalogModelInfo, 'cost'>): boolean {
  if (!Array.isArray(model.cost) || model.cost.length === 0) return false
  return model.cost.every(isZeroCostTier)
}

export function destinationOf(model: Pick<CatalogModelInfo, 'providerID' | 'id' | 'modelID'>): string {
  return `${model.providerID}/${model.id}`
}

/**
 * Select a policy-eligible reflection model without silently falling back to paid inference.
 */
export function selectReflectionModel(input: {
  mode: InferenceMode
  customModel?: string | null
  models: readonly CatalogModelInfo[]
  canDiscloseRemote: (destination: string) => boolean
}): ModelSelectionResult {
  if (input.mode === 'offline') {
    return { ok: false, reason: 'offline' }
  }

  const enabled = input.models.filter((m) => m.enabled)

  if (input.mode === 'local') {
    const localModel = enabled.find((m) => m.isApprovedLocal)
    if (!localModel) return { ok: false, reason: 'no_local_model' }
    return { ok: true, model: localModel, destination: destinationOf(localModel) }
  }

  if (input.mode === 'custom') {
    const target = input.customModel?.trim()
    if (!target) return { ok: false, reason: 'no_eligible_model' }
    const match = enabled.find((m) => {
      const destId = `${m.providerID}/${m.id}`
      const destModelId = m.modelID ? `${m.providerID}/${m.modelID}` : ''
      return destId === target || destModelId === target
    })
    if (!match) return { ok: false, reason: 'no_eligible_model' }
    const dest = destinationOf(match)
    if (!match.isApprovedLocal && !input.canDiscloseRemote(dest)) {
      return { ok: false, reason: 'policy_denied' }
    }
    return { ok: true, model: match, destination: dest }
  }

  const localAuto = enabled.find((m) => m.isApprovedLocal)
  if (localAuto) {
    return { ok: true, model: localAuto, destination: destinationOf(localAuto) }
  }

  const freeRemote = enabled.filter((m) => !m.isApprovedLocal && isVerifiedFreeModel(m))
  for (const candidate of freeRemote) {
    const dest = destinationOf(candidate)
    if (input.canDiscloseRemote(dest)) {
      return { ok: true, model: candidate, destination: dest }
    }
  }
  if (freeRemote.length > 0) {
    return { ok: false, reason: 'policy_denied' }
  }
  return { ok: false, reason: 'no_eligible_model' }
}
