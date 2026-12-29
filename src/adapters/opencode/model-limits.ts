import type { Plugin } from '@opencode/plugin'

type ServerContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

export function createModelLimitsResolver(ctx: ServerContext) {
  const modelLimitsCache = new Map<string, { context?: number; output?: number }>()
  return async function resolveModelLimits(
    providerID: string,
    modelID: string,
    forceRefresh = false,
  ): Promise<{ context?: number; output?: number } | undefined> {
    const key = `${providerID}/${modelID}`
    if (!forceRefresh && modelLimitsCache.has(key)) {
      return modelLimitsCache.get(key)
    }
    if (!ctx.model?.list) return undefined
    try {
      const res = await ctx.model.list()
      const list = Array.isArray(res)
        ? res
        : res && typeof res === 'object' && 'data' in res && Array.isArray((res as { data?: unknown }).data)
          ? (res as { data: unknown[] }).data
          : []
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as {
          id?: unknown
          modelID?: unknown
          providerID?: unknown
          limit?: { context?: unknown; output?: unknown }
        }
        if (m.providerID === providerID && (m.id === modelID || m.modelID === modelID)) {
          const limits = {
            context: typeof m.limit?.context === 'number' ? m.limit.context : undefined,
            output: typeof m.limit?.output === 'number' ? m.limit.output : undefined,
          }
          modelLimitsCache.set(key, limits)
          return limits
        }
      }
    } catch {
      // Fall back to default budget when model metadata is unavailable.
    }
    return modelLimitsCache.get(key)
  }
}
