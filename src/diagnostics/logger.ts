const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const rec = error as { code?: unknown; name?: unknown }
  if (typeof rec.code === 'string' && SAFE_CODE_RE.test(rec.code)) return rec.code
  if (typeof rec.name === 'string' && SAFE_CODE_RE.test(rec.name)) return rec.name
  return undefined
}

/**
 * Emit a privacy-sanitized diagnostic log line to stderr.
 * Never logs error messages, file paths, or memory/user content.
 */
export function logDiagnostic(
  component: 'storage' | 'lifecycle' | 'skills' | 'learning' | 'control' | 'rpc',
  code: string,
  error?: unknown,
): void {
  try {
    const safeComp = SAFE_CODE_RE.test(component) ? component : 'unknown'
    const normalizedCode = code.trim().replace(/\s+/g, '_')
    const safeCode = SAFE_CODE_RE.test(normalizedCode) ? normalizedCode : 'error'
    const errCode = extractErrorCode(error)
    const suffix = errCode ? ` (${errCode})` : ''
    console.error(`[novera] ${safeComp}: ${safeCode}${suffix}`)
  } catch {
    // Logging must never crash plugin lifecycle.
  }
}
