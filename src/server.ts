import { Plugin } from '@opencode/plugin'
import manifest from '../package.json' with { type: 'json' }
import { attachLifecycleHooks } from './adapters/opencode/lifecycle.js'
import { attachSkillAdapter } from './adapters/opencode/skills.js'
import { createBootstrapRunner } from './continuity/bootstrap.js'
import { isLoopbackUrl } from './control/client.js'
import { startLocalControlServer } from './control/server.js'
import type { CatalogModelInfo } from './inference/selector.js'
import { createReflectionWorker } from './learning/reflection.js'
import { createApprovalService } from './privacy/approvals.js'
import { novera } from './rpc.js'
import { openStorage } from './storage/index.js'

export default Plugin.define({
  id: 'novera',
  async setup(ctx) {
    const storage = await openStorage()
    const status = {
      protocol: 1, version: manifest.version, server: 'ready',
      storage: storage.finding === 'ok' ? 'ready' : 'unavailable',
    } as const

    let controls: 'locked' | 'local-only' = 'locked'
    let controlServer: { close(): Promise<void> } | undefined
    let lifecycle: { dispose(): Promise<void>; activeExecutionCount(): number } | undefined
    let skillAdapter: Awaited<ReturnType<typeof attachSkillAdapter>> | undefined
    if (
      storage.finding === 'ok' &&
      storage.memory &&
      storage.privateStore &&
      storage.grants &&
      storage.resolveScope &&
      ctx.location?.directory
    ) {
      const scope = storage.resolveScope(ctx.location)
      if (scope) {
        if (storage.skills && storage.skillsRootDir) {
          try {
            skillAdapter = await attachSkillAdapter({
              ctx,
              scope,
              skills: storage.skills,
              skillsRootDir: storage.skillsRootDir,
            })
          } catch {
            skillAdapter = undefined
          }
        }
        try {
          lifecycle = await attachLifecycleHooks({
            ctx,
            scope,
            memory: storage.memory,
            privateStore: storage.privateStore,
            grants: storage.grants,
            continuity: storage.continuity,
            learning: storage.learning,
            skills: storage.skills,
            metrics: storage.metrics,
            refreshManualSkills: skillAdapter?.refreshManualSkills,
          })
        } catch {
          lifecycle = undefined
        }
        try {
          const grants = storage.grants
          const bootstrap = storage.continuity && ctx.session
            ? createBootstrapRunner({
                scope,
                continuity: storage.continuity,
                memory: storage.memory,
                privateStore: storage.privateStore,
                listSessions: (input) => ctx.session.list(input),
                getSessionContext: (sessionID) => ctx.session.context({ sessionID }),
                isBusy: () => (lifecycle?.activeExecutionCount() ?? 0) > 0,
              })
            : undefined
          const listCatalogModels = async (): Promise<CatalogModelInfo[]> => {
            if (!ctx.model?.list) return []
            const res = await ctx.model.list()
            const list = Array.isArray(res) ? res : (res?.data ?? [])
            const providerLocal = new Map<string, boolean>()
            const out: CatalogModelInfo[] = []
            for (const m of list) {
              if (!providerLocal.has(m.providerID)) {
                let local = false
                try {
                  const p = await ctx.provider.get({ providerID: m.providerID })
                  const info = p && typeof p === 'object' && 'data' in p
                    ? (p as { data?: { settings?: { baseURL?: unknown } } }).data
                    : (p as { settings?: { baseURL?: unknown } } | undefined)
                  local = typeof info?.settings?.baseURL === 'string' && isLoopbackUrl(info.settings.baseURL)
                } catch {
                  local = false
                }
                providerLocal.set(m.providerID, local)
              }
              out.push({
                id: m.id,
                modelID: m.modelID,
                providerID: m.providerID,
                enabled: m.enabled,
                isApprovedLocal: providerLocal.get(m.providerID) ?? false,
                cost: m.cost,
              })
            }
            return out
          }
          const learning = storage.learning
          const reflection = learning
            ? createReflectionWorker({
                learning,
                scope: scope.id,
                listCatalogModels,
                canDiscloseRemote: (destination) =>
                  !learning.getSettings(scope.id).localOnlyDisclosure &&
                  grants.canDisclose({
                    scope: scope.id,
                    purpose: 'reflection',
                    destination,
                    dataClass: 'project-fact',
                    isApprovedLocal: false,
                  }),
                generateText: ctx.experimental?.generate?.text
                  ? async (input) => {
                      const res = await ctx.experimental.generate.text(input, {
                        signal: AbortSignal.timeout(15_000),
                      })
                      return res.text
                    }
                  : undefined,
                isBusy: () => (lifecycle?.activeExecutionCount() ?? 0) > 0,
              })
            : undefined
          const approvals = createApprovalService({
            privateStore: storage.privateStore,
            grants,
            backup: storage.backupStore,
            continuity: storage.continuity,
            learning: storage.learning,
            skills: storage.skills,
            metrics: storage.metrics,
            skillsRootDir: storage.skillsRootDir,
            getInstalledManualSkills: skillAdapter?.getInstalledManualSkills,
            worktree: scope.directory,
          })
          controlServer = await startLocalControlServer({
            approvals,
            projectScope: scope.id,
            directory: scope.directory,
            bootstrap,
            reflection,
            onSkillsChanged: skillAdapter?.syncAndReload,
            refreshManualSkills: skillAdapter?.refreshManualSkills,
          })
          controls = 'local-only'
        } catch {
          controlServer = undefined
          controls = 'locked'
        }
      }
    }

    const shutdown = async () => {
      try {
        await skillAdapter?.dispose()
      } finally {
        try {
          await lifecycle?.dispose()
        } finally {
          try {
            await controlServer?.close()
          } finally {
            storage.close()
          }
        }
      }
    }

    try {
      const registration = await ctx.rpc.register(novera, {
        async status() { return status },
        async doctorSummary() { return { ...status, finding: storage.finding, controls } },
      })
      return async () => {
        try {
          await registration.dispose()
        } finally {
          await shutdown()
        }
      }
    } catch (error) {
      await shutdown()
      throw error
    }
  },
})
