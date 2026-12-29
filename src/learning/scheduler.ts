import { randomUUID } from 'node:crypto'
import type { LeaseStore } from '../storage/lease-store.js'
import type { LearningStore } from '../storage/learning-store.js'
import type { PrivateMemoryStore } from '../storage/private-memory.js'
import { runRetentionMaintenance } from './retention.js'

export type IdleScheduleReason = 'execution-idle' | 'recovery'

export type IdleLearningScheduler = {
  schedule(reason: IdleScheduleReason): void
  runNow(): Promise<void>
  dispose(): void
}

const DEFAULT_DEBOUNCE_MS = 5_000
const DEFAULT_RECOVERY_DEBOUNCE_MS = 15_000
const DEFAULT_REFLECT_COOLDOWN_MS = 30_000
const DEFAULT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
const DEFAULT_LEASE_TTL_MS = 60_000

/**
 * Opportunistic, single-concurrency idle maintenance scheduler.
 * Runs pending reflection jobs and periodic retention sweeps when OpenCode is idle.
 */
export function createIdleLearningScheduler(deps: {
  scope: string
  worktree: string
  learning: Pick<LearningStore, 'getSettings' | 'listJobs' | 'runRetention'>
  reflection: { processPending(opts?: { maxJobs?: number; respectLoad?: boolean }): Promise<unknown> }
  privateStore: Pick<PrivateMemoryStore, 'runImmediate'>
  isBusy: () => boolean
  leaseStore?: LeaseStore
  leaseOwner?: string
  leaseTtlMs?: number
  flushPendingRetrievalBuffers?: (nowMs: number) => void
  pruneAdmissionTrace?: (scope: string, nowMs: number) => void
  withMaintenanceTimeout?: <T>(fn: () => T) => T
  debounceMs?: number
  recoveryDebounceMs?: number
  reflectCooldownMs?: number
  retentionIntervalMs?: number
  now?: () => number
  onError?: (code: string, error: unknown) => void
}): IdleLearningScheduler {
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const recoveryDebounceMs = deps.recoveryDebounceMs ?? DEFAULT_RECOVERY_DEBOUNCE_MS
  const reflectCooldownMs = deps.reflectCooldownMs ?? DEFAULT_REFLECT_COOLDOWN_MS
  const retentionIntervalMs = deps.retentionIntervalMs ?? DEFAULT_RETENTION_INTERVAL_MS
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const leaseOwner = deps.leaseOwner ?? `pid-${process.pid}-${randomUUID().slice(0, 8)}`
  const withTimeout = deps.withMaintenanceTimeout ?? (<T>(fn: () => T) => fn())
  const now = deps.now ?? (() => Date.now())

  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduledAt = 0
  let disposed = false
  let inFlight = false
  let lastReflectAt = 0
  let lastRetentionAt = 0

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
      scheduledAt = 0
    }
  }

  async function runNow(): Promise<void> {
    if (disposed || inFlight || deps.isBusy()) return
    if (deps.learning.getSettings(deps.scope).paused) return

    inFlight = true
    let leaseHeld = false
    try {
      if (deps.leaseStore) {
        leaseHeld = withTimeout(() => deps.leaseStore!.tryAcquire(deps.scope, leaseOwner, leaseTtlMs, now()))
        if (!leaseHeld) return
      }

      const ts = now()
      if (deps.flushPendingRetrievalBuffers) withTimeout(() => deps.flushPendingRetrievalBuffers!(ts))
      if (deps.pruneAdmissionTrace) withTimeout(() => deps.pruneAdmissionTrace!(deps.scope, ts))
      if (ts - lastReflectAt >= reflectCooldownMs) {
        const jobs = deps.learning.listJobs(deps.scope, 10)
        const hasPending = jobs.some((job) => job.status === 'queued' || job.status === 'deferred')
        if (hasPending) {
          await deps.reflection.processPending({ maxJobs: 2, respectLoad: true })
          lastReflectAt = now()
        }
      }

      if (!disposed && !deps.isBusy()) {
        const currentTs = now()
        if (lastRetentionAt === 0 || currentTs - lastRetentionAt >= retentionIntervalMs) {
          withTimeout(() =>
            deps.privateStore.runImmediate(() =>
              runRetentionMaintenance(deps.learning, deps.scope, deps.worktree, currentTs),
            ),
          )
          lastRetentionAt = currentTs
        }
      }
    } catch (error) {
      deps.onError?.('idle_maintenance_failed', error)
    } finally {
      if (leaseHeld && deps.leaseStore) {
        try {
          withTimeout(() => deps.leaseStore!.release(deps.scope, leaseOwner))
        } catch {
          // Best-effort lease release on shutdown or DB close.
        }
      }
      inFlight = false
    }
  }

  function schedule(reason: IdleScheduleReason): void {
    if (disposed || deps.learning.getSettings(deps.scope).paused) return
    const delay = reason === 'recovery' ? recoveryDebounceMs : debounceMs
    const targetAt = now() + delay
    if (timer && reason === 'recovery' && scheduledAt > 0 && scheduledAt <= targetAt) {
      return
    }
    clearTimer()
    scheduledAt = targetAt
    timer = setTimeout(() => {
      timer = undefined
      scheduledAt = 0
      void runNow()
    }, delay)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  function dispose(): void {
    disposed = true
    clearTimer()
    if (deps.leaseStore) {
      try {
        withTimeout(() => deps.leaseStore!.release(deps.scope, leaseOwner))
      } catch {
        // Best-effort lease release on dispose.
      }
    }
  }

  return { schedule, runNow, dispose }
}
