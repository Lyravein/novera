import { Plugin } from '@opencode/plugin'
import manifest from '../package.json' with { type: 'json' }
import { attachLifecycleHooks } from './adapters/opencode/lifecycle.js'
import { attachSkillAdapter } from './adapters/opencode/skills.js'
import { createBootstrapRunner } from './continuity/bootstrap.js'
import { isLoopbackUrl } from './control/client.js'
import { startLocalControlServer } from './control/server.js'
import type { CatalogModelInfo } from './inference/selector.js'
import { createReflectionWorker } from './learning/reflection.js'
import { createIdleLearningScheduler, type IdleLearningScheduler } from './learning/scheduler.js'
import { logDiagnostic } from './diagnostics/logger.js'
import { getPlatformMatrix, type DoctorControlsReason } from './diagnostics/platform.js'
import { createApprovalService } from './privacy/approvals.js'
import { doctor, novera } from './rpc.js'
import { openStorage } from './storage/index.js'
import type { z } from 'zod'

export default Plugin.define({
  id: 'novera',
  async setup(ctx) {
    const storage = await openStorage()
    const status = {
      protocol: 1, version: manifest.version, server: 'ready',
      storage: storage.finding === 'ok' ? 'ready' : 'unavailable',
    } as const

    let finding: z.infer<typeof doctor>['finding'] = storage.finding
    if (storage.finding !== 'ok') {
      logDiagnostic('storage', storage.finding)
    }

    const platformInfo = getPlatformMatrix()
    let controls: 'locked' | 'local-only' = 'locked'
    let controlsReason: DoctorControlsReason =
      storage.finding !== 'ok'
        ? 'storage-unavailable'
        : !ctx.location?.directory
          ? 'no-project-directory'
          : 'scope-unavailable'
    let controlServer: { close(): Promise<void> } | undefined
    let lifecycle: { dispose(): Promise<void>; activeExecutionCount(): number } | undefined
    let idleScheduler: IdleLearningScheduler | undefined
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
          } catch (error) {
            skillAdapter = undefined
            logDiagnostic('skills', 'attach_failed', error)
            if (finding === 'ok') finding = 'skills unavailable'
          }
        }
        const grants = storage.grants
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
        idleScheduler = learning && reflection
          ? createIdleLearningScheduler({
              scope: scope.id,
              worktree: scope.directory,
              learning,
              reflection,
              privateStore: storage.privateStore,
              isBusy: () => (lifecycle?.activeExecutionCount() ?? 0) > 0,
              onError: (code, err) => logDiagnostic('learning', code, err),
            })
          : undefined
        try {
          lifecycle = await attachLifecycleHooks({
            ctx,
            scope,
            memory: storage.memory,
            privateStore: storage.privateStore,
            grants,
            continuity: storage.continuity,
            learning: storage.learning,
            skills: storage.skills,
            metrics: storage.metrics,
            refreshManualSkills: skillAdapter?.refreshManualSkills,
            onIdle: (reason) => idleScheduler?.schedule(reason),
          })
        } catch (error) {
          lifecycle = undefined
          logDiagnostic('lifecycle', 'attach_failed', error)
          if (storage.finding === 'ok') finding = 'lifecycle unavailable'
        }
        try {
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
            listProjects: storage.listProjects,
            relinkScope: storage.relinkScope,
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
          controlsReason = 'ok'
        } catch (error) {
          logDiagnostic('control', 'start_failed', error)
          controlServer = undefined
          controls = 'locked'
          controlsReason = platformInfo.localIpcSupported ? 'ipc-start-failed' : 'unsupported-platform'
        }
      }
    }

    const shutdown = async () => {
      idleScheduler?.dispose()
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
        async doctorSummary() {
          return {
            ...status,
            finding,
            controls,
            platform: platformInfo.currentTarget,
            supportLevel: platformInfo.supportLevel,
            controlsReason,
          }
        },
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
