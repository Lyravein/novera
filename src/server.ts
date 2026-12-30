import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Plugin } from '@opencode/plugin'
import manifest from '../package.json' with { type: 'json' }
import { attachLifecycleHooks } from './adapters/opencode/lifecycle.js'
import { extractVerifiedCommandsFromHostMessages } from './adapters/opencode/messages.js'
import { attachSkillAdapter } from './adapters/opencode/skills.js'
import { createBootstrapRunner } from './continuity/bootstrap.js'
import { isLoopbackUrl } from './control/client.js'
import { startLocalControlServer } from './control/server.js'
import type { CatalogModelInfo } from './inference/selector.js'
import { createReflectionWorker } from './learning/reflection.js'
import { createIdleLearningScheduler, type IdleLearningScheduler } from './learning/scheduler.js'
import {
  configureOperationalLog,
  logDiagnostic,
  readOperationalLogState,
  recordLifecycleMarker,
} from './diagnostics/logger.js'
import { getPlatformMatrix, type DoctorControlsReason } from './diagnostics/platform.js'
import { createServerApprovals } from './privacy/server-approvals.js'
import { createAdmissionTraceBuffer } from './retrieval/admission-trace.js'
import { doctor, novera } from './rpc.js'
import { resolveDataDir } from './storage/fs-guard.js'
import { openStorage } from './storage/index.js'
import { listOutdatedArtifacts } from './storage/purge.js'
import type { z } from 'zod'

const activeInstances = new Map<string, () => Promise<void>>()
let activeSetupCount = 0

export default Plugin.define({
  id: 'novera',
  async setup(ctx) {
    let canonicalDirectory: string | undefined
    if (ctx.location?.directory) {
      try {
        canonicalDirectory = realpathSync(ctx.location.directory)
      } catch {
        canonicalDirectory = ctx.location.directory
      }
    }
    const guardKey = canonicalDirectory ? `${process.pid}:${canonicalDirectory}` : undefined
    const prior = guardKey ? activeInstances.get(guardKey) : undefined
    if (prior) {
      await prior()
      logDiagnostic('control', 'duplicate_setup_reloaded')
    }

    let dataDir: string | undefined
    try {
      dataDir = resolveDataDir()
    } catch {
      dataDir = undefined
    }

    let logConfigured = false
    try {
      configureOperationalLog({
        logDir: join(resolveDataDir(), 'logs'),
        version: manifest.version,
      })
      logConfigured = true
    } catch {
      // Unsupported platform or unsafe log dir fails closed.
    }

    let priorAbnormalExit = false
    let baselineEntryCount = 0
    if (logConfigured) {
      try {
        if (activeSetupCount === 0) {
          recordLifecycleMarker('startup', { pid: process.pid })
        }
        const logState = readOperationalLogState({ currentPid: process.pid })
        priorAbnormalExit = logState.previousAbnormalExit
        baselineEntryCount = logState.entries.length
      } catch {
        // Operational log inspection must never block plugin setup.
      }
    }
    activeSetupCount++

    const storage = await openStorage()
    const status = {
      protocol: 1, version: manifest.version, server: 'ready',
      storage: storage.finding === 'ok' ? 'ready' : 'unavailable',
    } as const

    let finding: z.infer<typeof doctor>['finding'] = storage.finding
    const initialStorageEvent = storage.finding !== 'ok' ? storage.finding.trim().replace(/\s+/g, '_') : undefined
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
    let lifecycle: Awaited<ReturnType<typeof attachLifecycleHooks>> | undefined
    let flushOnClose: (() => void) | undefined
    let idleScheduler: IdleLearningScheduler | undefined
    let skillAdapter: Awaited<ReturnType<typeof attachSkillAdapter>> | undefined
    let runtimeDegradedCode: string | undefined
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
            runtimeDegradedCode = 'skills:attach_failed'
            logDiagnostic('skills', 'attach_failed', error)
            if (finding === 'ok') finding = 'skills unavailable'
          }
        }
        const traceBuffer = storage.admission && createAdmissionTraceBuffer(storage.admission)
        const flushPendingRetrievalBuffers = (nowMs: number) => {
          lifecycle?.flushPendingRetrievalBuffers()
          storage.metrics?.pruneMetrics(scope.id, nowMs)
        }
        flushOnClose = () => {
          const nowMs = Date.now()
          flushPendingRetrievalBuffers(nowMs)
          storage.admission?.pruneRetention(scope.id, nowMs)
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
              leaseStore: storage.leases,
              flushPendingRetrievalBuffers,
              pruneAdmissionTrace: storage.admission?.pruneRetention,
              withMaintenanceTimeout: storage.withMaintenanceTimeout,
              onError: (code, err) => {
                runtimeDegradedCode = `learning:${code}`.slice(0, 64)
                logDiagnostic('learning', code, err)
              },
            })
          : undefined
        try {
          lifecycle = await attachLifecycleHooks({
            claims: storage.claims,
            sessionPurge: storage.sessionPurge,
            traceBuffer,
            ctx,
            scope,
            memory: storage.memory,
            privateStore: storage.privateStore,
            grants,
            continuity: storage.continuity,
            learning: storage.learning,
            skills: storage.skills,
            metrics: storage.metrics,
            companionsReady: skillAdapter?.companionsReady ?? (() => false),
            onIdle: (reason) => idleScheduler?.schedule(reason),
            onDiagnostic: (component, code, err) => {
              runtimeDegradedCode = `${component}:${code}`.slice(0, 64)
              logDiagnostic(component, code, err)
            },
          })
        } catch (error) {
          lifecycle = undefined
          runtimeDegradedCode = 'lifecycle:attach_failed'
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
                extractSessionCommands: extractVerifiedCommandsFromHostMessages,
                isBusy: () => (lifecycle?.activeExecutionCount() ?? 0) > 0,
                leaseStore: storage.leases,
                withMaintenanceTimeout: storage.withMaintenanceTimeout,
              })
            : undefined
          const approvals = createServerApprovals(storage, {
            traceBuffer,
            onScopeMutated: lifecycle?.invalidateScope,
            dataDir,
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
          controlsReason = 'ok'
        } catch (error) {
          runtimeDegradedCode = 'control:start_failed'
          logDiagnostic('control', 'start_failed', error)
          controlServer = undefined
          controls = 'locked'
          controlsReason = platformInfo.localIpcSupported ? 'ipc-start-failed' : 'unsupported-platform'
        }
      }
    }

    let registration: { dispose(): Promise<void> } | undefined
    let shutdownPromise: Promise<void> | undefined
    const shutdown = () => {
      if (shutdownPromise) return shutdownPromise
      shutdownPromise = (async () => {
        if (guardKey && activeInstances.get(guardKey) === shutdown) {
          activeInstances.delete(guardKey)
        }
        try {
          await registration?.dispose()
        } finally {
          idleScheduler?.dispose()
          try {
            await lifecycle?.dispose()
          } finally {
            try {
              await controlServer?.close()
            } finally {
              try {
                // Companion revalidation needs the skill adapter until the final flush completes.
                if (flushOnClose) storage.withMaintenanceTimeout?.(flushOnClose)
              } catch {
                logDiagnostic('storage', 'retrieval_flush_failed')
              } finally {
                try {
                  try {
                    await skillAdapter?.dispose()
                  } finally {
                    storage.close()
                  }
                } finally {
                  activeSetupCount = Math.max(0, activeSetupCount - 1)
                  if (logConfigured && activeSetupCount === 0) {
                    try {
                      recordLifecycleMarker('shutdown_clean', { pid: process.pid })
                    } catch {
                      // Best-effort clean shutdown marker.
                    }
                  }
                }
              }
            }
          }
        }
      })()
      return shutdownPromise
    }

    if (guardKey) {
      const raced = activeInstances.get(guardKey)
      if (raced) {
        await raced()
        logDiagnostic('control', 'duplicate_setup_reloaded')
      }
      activeInstances.set(guardKey, shutdown)
    }

    try {
      registration = await ctx.rpc.register(novera, {
        async status() { return status },
        async doctorSummary() {
          const streamState = lifecycle?.eventStreamState()
          let lastDegradedCode = runtimeDegradedCode
          if (!lastDegradedCode && logConfigured) {
            try {
              const entries = readOperationalLogState().entries.slice(baselineEntryCount)
              for (let i = entries.length - 1; i >= 0; i--) {
                const entry = entries[i]
                if (entry.event === 'startup' || entry.event === 'shutdown_clean' || entry.event.startsWith('info_')) {
                  continue
                }
                if (initialStorageEvent && entry.component === 'storage' && entry.event === initialStorageEvent) {
                  continue
                }
                lastDegradedCode = `${entry.component}:${entry.event}`.slice(0, 64)
                break
              }
            } catch {
              // Ignore operational log read errors in status RPC.
            }
          }
          if (!lastDegradedCode && streamState === 'dead') {
            lastDegradedCode = 'lifecycle:event_stream_dead'
          }
          let walPending = false
          try {
            walPending = storage.walPending()
          } catch {
            lastDegradedCode ??= 'storage:wal_status_failed'
          }
          let outdatedArtifactsCount = 0
          if (storage.finding === 'ok' && dataDir && storage.backupStore) {
            try {
              outdatedArtifactsCount = listOutdatedArtifacts(dataDir, storage.backupStore.lastPurgeAt()).length
            } catch {
              outdatedArtifactsCount = 0
            }
          }
          return {
            ...status,
            finding,
            controls,
            platform: platformInfo.currentTarget,
            supportLevel: platformInfo.supportLevel,
            controlsReason,
            ...(streamState === 'dead' ? { eventStream: 'dead' as const } : {}),
            ...(priorAbnormalExit ? { abnormalExit: true } : {}),
            ...(walPending ? { walPending } : {}),
            ...(outdatedArtifactsCount > 0 ? { outdatedArtifactsCount } : {}),
            ...(lastDegradedCode ? { lastDegradedCode } : {}),
          }
        },
      })
      return shutdown
    } catch (error) {
      await shutdown()
      throw error
    }
  },
})
