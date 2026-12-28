import { validateMemoryBody } from '../privacy/filter.js'
import { extractUserObjectiveText } from '../retrieval/query.js'
import type { CheckpointRecord, CheckpointStatus } from '../storage/continuity-store.js'

export type SanitizedCheckpointDraft = {
  status: Exclude<CheckpointStatus, 'completed'>
  goal: string
  currentState: string
  completedWork: string[]
  decisions: string[]
  blockers: string[]
  openTasks: string[]
  nextSteps: string[]
  memoryRefs: string[]
  modelId: string | null
}

export type CheckpointValidationResult =
  | { ok: true; draft: SanitizedCheckpointDraft }
  | { ok: false; reason: 'invalid' | 'sensitive' }

const REF_KEY_RE = /^[a-z0-9:_-]{1,64}$/i
const STALE_AGE_MS = 7 * 24 * 60 * 60 * 1000

function clipText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > maxLen ? singleLine.slice(0, maxLen).trim() : singleLine
}

function sanitizeStrictList(
  items: readonly string[] | undefined,
  maxItems: number,
  maxLen: number,
): { ok: true; values: string[] } | { ok: false; reason: 'invalid' | 'sensitive' } {
  if (!items) return { ok: true, values: [] }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    if (out.length >= maxItems) break
    const trimmed = clipText(raw, maxLen)
    if (!trimmed) continue
    const checked = validateMemoryBody(trimmed)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const key = checked.body.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(checked.body)
  }
  return { ok: true, values: out }
}

function sanitizeBestEffortList(
  items: readonly string[] | undefined,
  maxItems: number,
  maxLen: number,
): string[] {
  if (!items) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    if (out.length >= maxItems) break
    if (typeof raw !== 'string') continue
    const clipped = clipText(raw, maxLen)
    if (!clipped) continue
    const checked = validateMemoryBody(clipped)
    if (!checked.ok) continue
    const key = checked.body.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(checked.body)
  }
  return out
}

function sanitizeMemoryRefs(refs: readonly string[] | undefined): string[] {
  if (!refs) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of refs) {
    if (out.length >= 12) break
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!REF_KEY_RE.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Strictly validate user-submitted checkpoint fields for privacy and length limits.
 */
export function sanitizeCheckpointInput(input: {
  status?: Exclude<CheckpointStatus, 'completed'>
  goal: string
  currentState: string
  completedWork?: readonly string[]
  decisions?: readonly string[]
  blockers?: readonly string[]
  openTasks?: readonly string[]
  nextSteps?: readonly string[]
  memoryRefs?: readonly string[]
  modelId?: string | null
}): CheckpointValidationResult {
  const goalClip = clipText(input.goal, 240)
  const stateClip = clipText(input.currentState, 400)
  const goalCheck = validateMemoryBody(goalClip)
  if (!goalCheck.ok) return { ok: false, reason: goalCheck.reason }
  const stateCheck = validateMemoryBody(stateClip)
  if (!stateCheck.ok) return { ok: false, reason: stateCheck.reason }

  const completed = sanitizeStrictList(input.completedWork, 8, 200)
  if (!completed.ok) return completed
  const decisions = sanitizeStrictList(input.decisions, 8, 200)
  if (!decisions.ok) return decisions
  const blockers = sanitizeStrictList(input.blockers, 8, 200)
  if (!blockers.ok) return blockers
  const openTasks = sanitizeStrictList(input.openTasks, 8, 200)
  if (!openTasks.ok) return openTasks
  const nextSteps = sanitizeStrictList(input.nextSteps, 8, 200)
  if (!nextSteps.ok) return nextSteps

  const modelId = typeof input.modelId === 'string' && input.modelId.trim()
    ? clipText(input.modelId, 128)
    : null

  return {
    ok: true,
    draft: {
      status: input.status ?? 'open',
      goal: goalCheck.body,
      currentState: stateCheck.body,
      completedWork: completed.values,
      decisions: decisions.values,
      blockers: blockers.values,
      openTasks: openTasks.values,
      nextSteps: nextSteps.values,
      memoryRefs: sanitizeMemoryRefs(input.memoryRefs),
      modelId,
    },
  }
}

const OBJECTIVE_CATEGORIES = ['build', 'test', 'refactor', 'debug', 'lint', 'format', 'install', 'migrate', 'typecheck']

export function summarizeObjectiveCategories(rawText: string): string {
  const fallback = 'Continue scoped project task'
  if (!validateMemoryBody(rawText).ok) return fallback
  const terms = new Set(rawText.toLowerCase().match(/[a-z0-9_-]+/g))
  const categories = OBJECTIVE_CATEGORIES.filter((category) => terms.has(category))
  return categories.length ? `Session topic: ${categories.join(', ')}` : fallback
}

/**
 * Build a privacy-filtered checkpoint draft from automated lifecycle signals.
 * Sensitive fragments are silently dropped and replaced with safe fallbacks.
 */
export function buildAutomatedCheckpointDraft(input: {
  status: Exclude<CheckpointStatus, 'completed'>
  goal?: string
  currentState?: string
  completedWork?: readonly string[]
  decisions?: readonly string[]
  blockers?: readonly string[]
  openTasks?: readonly string[]
  nextSteps?: readonly string[]
  memoryRefs?: readonly string[]
  modelId?: string | null
}): SanitizedCheckpointDraft {
  const state = input.status === 'compacted'
    ? 'Session compacted; verify state before continuing'
    : input.status === 'interrupted' ? 'Execution interrupted' : 'Checkpoint captured'

  return {
    status: input.status,
    goal: summarizeObjectiveCategories(input.goal ?? ''),
    currentState: input.currentState && !validateMemoryBody(input.currentState).ok ? 'Checkpoint captured' : state,
    completedWork: sanitizeBestEffortList(input.completedWork, 8, 200)
      .filter((line) => /^Used tool: (bash|shell|read|write|edit|grep|glob|apply_patch|task|webfetch)$/.test(line)),
    decisions: [],
    blockers: sanitizeBestEffortList(input.blockers, 8, 200)
      .filter((line) => line === 'Interrupted: user' || line === 'Interrupted: execution stopped'),
    openTasks: [],
    nextSteps: input.status === 'interrupted' ? ['Verify worktree state and resume interrupted task'] : [],
    memoryRefs: sanitizeMemoryRefs(input.memoryRefs),
    modelId: typeof input.modelId === 'string' && input.modelId.trim() ? clipText(input.modelId, 128) : null,
  }
}

/**
 * Stage structured progress before compaction without storing raw conversation transcripts.
 */
export function extractCompactionDraft(
  messages: ReadonlyArray<unknown>,
  activeFactKeys: readonly string[],
  modelId?: string,
): SanitizedCheckpointDraft {
  const objective = extractUserObjectiveText(messages)
  const toolNames: string[] = []
  const seenTools = new Set<string>()

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const rec = msg as { role?: unknown; content?: unknown }
    if (rec.role !== 'assistant' || !Array.isArray(rec.content)) continue
    for (const part of rec.content) {
      if (!part || typeof part !== 'object') continue
      const p = part as { type?: unknown; toolName?: unknown; name?: unknown }
      if (p.type !== 'tool-call' && p.type !== 'tool') continue
      const rawName = typeof p.toolName === 'string' ? p.toolName : typeof p.name === 'string' ? p.name : ''
      const cleanName = rawName.trim()
      if (cleanName && !seenTools.has(cleanName) && toolNames.length < 8) {
        seenTools.add(cleanName)
        toolNames.push(`Used tool: ${cleanName}`)
      }
    }
  }

  return buildAutomatedCheckpointDraft({
    status: 'compacted',
    goal: objective,
    currentState: 'Session compacted; verify state before continuing',
    completedWork: toolNames,
    memoryRefs: activeFactKeys,
    modelId,
  })
}

/**
 * Format an authorized checkpoint for transient injection within maxChars.
 * Drops forgotten memory refs and flags stale or interrupted checkpoints for verification.
 */
export function formatCheckpointLines(
  checkpoint: CheckpointRecord,
  opts: {
    activeFactKeys: ReadonlySet<string>
    maxChars: number
    nowMs?: number
  },
): string[] {
  if (opts.maxChars <= 0) return []
  const nowMs = opts.nowMs ?? Date.now()
  const hadMissingRefs = checkpoint.memoryRefs.some((key) => !opts.activeFactKeys.has(key))
  const validRefs = checkpoint.memoryRefs.filter((key) => opts.activeFactKeys.has(key))
  const isStale = nowMs - checkpoint.updatedAt > STALE_AGE_MS || hadMissingRefs

  const candidates: string[] = [
    `- [handoff/${checkpoint.status} rev ${checkpoint.revision}] Goal: ${checkpoint.goal}`,
    `  State: ${checkpoint.currentState}`,
  ]
  if (checkpoint.completedWork.length > 0) {
    candidates.push(`  Completed: ${checkpoint.completedWork.join('; ')}`)
  }
  if (checkpoint.decisions.length > 0) {
    candidates.push(`  Decisions: ${checkpoint.decisions.join('; ')}`)
  }
  if (checkpoint.blockers.length > 0) {
    candidates.push(`  Blockers: ${checkpoint.blockers.join('; ')}`)
  }
  if (checkpoint.openTasks.length > 0) {
    candidates.push(`  Open tasks: ${checkpoint.openTasks.join('; ')}`)
  }
  if (checkpoint.nextSteps.length > 0) {
    candidates.push(`  Next: ${checkpoint.nextSteps.join('; ')}`)
  }
  if (validRefs.length > 0) {
    candidates.push(`  Refs: ${validRefs.join(', ')}`)
  }
  if (isStale || checkpoint.status === 'interrupted') {
    candidates.push('  Note: verify current worktree state before relying on prior progress.')
  }

  const lines: string[] = []
  let total = 0
  for (const line of candidates) {
    const checked = validateMemoryBody(line)
    if (!checked.ok) continue
    const nextLen = total + (lines.length > 0 ? 1 : 0) + line.length
    if (nextLen > opts.maxChars) break
    lines.push(line)
    total = nextLen
  }
  return lines
}
