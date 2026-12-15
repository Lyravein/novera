export type ContextBudgetMode = 'normal' | 'resume'

export type ContextBudget = {
  mode: ContextBudgetMode
  maxTokens: number
  maxChars: number
  checkpointMaxChars: number
  memoryMaxChars: number
  maxItems: number
}

const DEFAULT_CONTEXT_LIMIT = 32_000

/**
 * Compute transient context injection budget from the active model's limits.
 * Larger models receive up to 600 tokens (normal) or 1,200 tokens (resume);
 * smaller models scale down proportionally.
 */
export function computeContextBudget(input: {
  contextLimit?: number
  outputLimit?: number
  mode: ContextBudgetMode
}): ContextBudget {
  const rawContext = input.contextLimit
  const contextLimit =
    typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext > 0
      ? Math.floor(rawContext)
      : DEFAULT_CONTEXT_LIMIT

  const rawOutput = input.outputLimit
  const outputLimit =
    typeof rawOutput === 'number' && Number.isFinite(rawOutput) && rawOutput >= 0
      ? Math.floor(rawOutput)
      : 0

  const reservedOutput = Math.min(outputLimit, Math.floor(contextLimit * 0.5))
  const effectiveContext = Math.max(1024, contextLimit - reservedOutput)

  if (input.mode === 'resume') {
    const maxTokens = Math.min(1200, Math.max(240, Math.floor(effectiveContext * 0.03)))
    const maxChars = maxTokens * 4
    const checkpointMaxChars = Math.floor(maxChars * 0.55)
    const memoryMaxChars = maxChars - checkpointMaxChars
    const maxItems = maxTokens <= 320 ? 2 : maxTokens <= 600 ? 4 : 6
    return {
      mode: 'resume',
      maxTokens,
      maxChars,
      checkpointMaxChars,
      memoryMaxChars,
      maxItems,
    }
  }

  const maxTokens = Math.min(600, Math.max(120, Math.floor(effectiveContext * 0.015)))
  const maxChars = maxTokens * 4
  const maxItems = maxTokens <= 150 ? 2 : maxTokens <= 300 ? 4 : 6
  return {
    mode: 'normal',
    maxTokens,
    maxChars,
    checkpointMaxChars: 0,
    memoryMaxChars: maxChars,
    maxItems,
  }
}
