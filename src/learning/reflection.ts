import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { selectReflectionModel, type CatalogModelInfo } from '../inference/selector.js'
import { validateMemoryBody } from '../privacy/filter.js'
import { hasUnsafeSkillDirectives } from '../skills/validator.js'
import type { LearningStore } from '../storage/learning-store.js'

const ReflectPayload = z.strictObject({
  category: z.string().min(1).max(32),
  failedAttempt: z.string().min(1).max(64),
  recoveryTool: z.string().min(1).max(64),
  source: z.string().min(1).max(128),
  taskKey: z.string().min(1).max(128),
  triggerTerms: z.array(z.string().min(1).max(32)).min(1).max(8),
})

const ModelReflectionOutput = z.strictObject({
  title: z.string().min(3).max(96),
  guidance: z.string().min(6).max(280),
  applicability: z.string().min(2).max(64).optional(),
})

export type ReflectionBatchResult = {
  processed: number
  completed: number
  deferred: number
  cancelled: number
  modelCalls: number
}

export type ReflectionWorker = ReturnType<typeof createReflectionWorker>

/**
 * Single-concurrency reflection worker with lease validation, generation checks,
 * outbound disclosure gating, and deterministic fallback in offline mode.
 */
export function createReflectionWorker(deps: {
  learning: Pick<
    LearningStore,
    | 'scopeGeneration'
    | 'isSourceExcluded'
    | 'getSettings'
    | 'claimNextJob'
    | 'finishJob'
    | 'upsertProcedureWithEvidence'
  >
  scope: string
  listCatalogModels: () => Promise<CatalogModelInfo[]>
  canDiscloseRemote: (destination: string) => boolean
  generateText?: (input: { prompt: string; model: { providerID: string; id: string } }) => Promise<string>
  isBusy: () => boolean
  now?: () => number
}) {
  const now = deps.now ?? (() => Date.now())
  let running = false

  async function processPending(opts?: {
    maxJobs?: number
    respectLoad?: boolean
    nowMs?: number
  }): Promise<ReflectionBatchResult> {
    const out: ReflectionBatchResult = {
      processed: 0,
      completed: 0,
      deferred: 0,
      cancelled: 0,
      modelCalls: 0,
    }
    const settingsAtStart = deps.learning.getSettings(deps.scope)
    if (running || settingsAtStart.paused) return out
    if (opts?.respectLoad !== false && deps.isBusy()) return out

    running = true
    const leaseOwner = `worker-${randomUUID()}`
    const maxJobs = Math.min(Math.max(opts?.maxJobs ?? 3, 1), 5)

    try {
      for (let i = 0; i < maxJobs; i++) {
        const ts = opts?.nowMs ?? now()
        const job = deps.learning.claimNextJob(deps.scope, leaseOwner, 60_000, ts)
        if (!job) break
        out.processed++

        let parsedPayload: z.infer<typeof ReflectPayload> | undefined
        try {
          const parsed = ReflectPayload.safeParse(JSON.parse(job.payload))
          if (parsed.success) parsedPayload = parsed.data
        } catch {
          parsedPayload = undefined
        }

        if (
          !parsedPayload ||
          deps.learning.scopeGeneration(deps.scope) !== job.scopeGeneration ||
          deps.learning.isSourceExcluded(deps.scope, parsedPayload.source)
        ) {
          deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
            status: 'cancelled',
            lastErrorCode: 'generation_mismatch',
            nowMs: now(),
          })
          out.cancelled++
          continue
        }

        const defaultTitle = `Prefer ${parsedPayload.recoveryTool} after ${parsedPayload.failedAttempt} failure`
        const defaultGuidance = `When ${parsedPayload.category} fails with ${parsedPayload.failedAttempt}, prefer ${parsedPayload.recoveryTool} and verify exit status.`
        let title = defaultTitle
        let guidance = defaultGuidance
        let applicability = 'project-default'

        const settings = deps.learning.getSettings(deps.scope)
        if (settings.paused) {
          deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
            status: 'deferred',
            lastErrorCode: 'paused',
            nowMs: now(),
          })
          out.deferred++
          continue
        }

        if (settings.inferenceMode !== 'offline') {
          let models: CatalogModelInfo[]
          try {
            models = await deps.listCatalogModels()
          } catch {
            deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
              status: 'deferred',
              lastErrorCode: 'catalog_error',
              nowMs: now(),
            })
            out.deferred++
            break
          }
          const effectiveCanDiscloseRemote = (destination: string) =>
            !settings.localOnlyDisclosure && deps.canDiscloseRemote(destination)
          const selection = selectReflectionModel({
            mode: settings.inferenceMode,
            customModel: settings.customModel,
            models,
            canDiscloseRemote: effectiveCanDiscloseRemote,
          })

          if (!selection.ok) {
            deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
              status: 'deferred',
              lastErrorCode: selection.reason,
              nowMs: now(),
            })
            out.deferred++
            break
          }

          if (deps.generateText) {
            try {
              const prompt = [
                'Synthesize a concise project procedure from sanitized signals as JSON.',
                'Return ONLY JSON with keys: title, guidance, applicability.',
                `Category: ${parsedPayload.category}`,
                `Failed approach: ${parsedPayload.failedAttempt}`,
                `Verified recovery: ${parsedPayload.recoveryTool}`,
              ].join('\n')
              out.modelCalls++
              const rawText = await deps.generateText({
                prompt,
                model: { providerID: selection.model.providerID, id: selection.model.id },
              })
              const jsonMatch = rawText.match(/\{[\s\S]*\}/)
              if (jsonMatch) {
                const candidate = ModelReflectionOutput.safeParse(JSON.parse(jsonMatch[0]))
                if (candidate.success) {
                  const tCheck = validateMemoryBody(candidate.data.title)
                  const gCheck = validateMemoryBody(candidate.data.guidance)
                  if (
                    tCheck.ok &&
                    gCheck.ok &&
                    !hasUnsafeSkillDirectives(tCheck.body) &&
                    !hasUnsafeSkillDirectives(gCheck.body)
                  ) {
                    title = tCheck.body.slice(0, 96)
                    guidance = gCheck.body.slice(0, 280)
                    if (candidate.data.applicability) {
                      const aCheck = validateMemoryBody(candidate.data.applicability)
                      if (aCheck.ok) applicability = aCheck.body.slice(0, 64)
                    }
                  }
                }
              }
            } catch {
              deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
                status: 'deferred',
                lastErrorCode: 'model_error',
                nowMs: now(),
              })
              out.deferred++
              break
            }
          }

          // Re-verify generation, exclusions, pause, and remote grant after async model call.
          const latestSettings = deps.learning.getSettings(deps.scope)
          if (
            deps.learning.scopeGeneration(deps.scope) !== job.scopeGeneration ||
            deps.learning.isSourceExcluded(deps.scope, parsedPayload.source) ||
            latestSettings.paused
          ) {
            deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
              status: 'cancelled',
              lastErrorCode: 'generation_mismatch',
              nowMs: now(),
            })
            out.cancelled++
            continue
          }
          if (!selection.model.isApprovedLocal && (latestSettings.localOnlyDisclosure || !deps.canDiscloseRemote(selection.destination))) {
            deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
              status: 'deferred',
              lastErrorCode: 'policy_denied',
              nowMs: now(),
            })
            out.deferred++
            continue
          }
        }

        const tCheck = validateMemoryBody(title)
        const gCheck = validateMemoryBody(guidance)
        if (!tCheck.ok || !gCheck.ok) {
          deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
            status: 'failed',
            lastErrorCode: 'filter_rejected',
            nowMs: now(),
          })
          continue
        }

        deps.learning.upsertProcedureWithEvidence({
          scope: deps.scope,
          key: `recovery:${parsedPayload.category}:${parsedPayload.recoveryTool}`,
          category: parsedPayload.category,
          title: tCheck.body,
          guidance: gCheck.body,
          triggerTerms: parsedPayload.triggerTerms,
          applicability,
          source: parsedPayload.source,
          taskKey: parsedPayload.taskKey,
          outcome: 'verified',
          nowMs: opts?.nowMs ?? now(),
        })

        deps.learning.finishJob(deps.scope, job.id, leaseOwner, {
          status: 'completed',
          lastErrorCode: null,
          nowMs: now(),
        })
        out.completed++
      }
    } finally {
      running = false
    }

    return out
  }

  return { processPending }
}
