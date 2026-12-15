const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /(?:^|[\s;,{["'`])(?:[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|DATABASE_URL|DB_PASS)[A-Z0-9_]*)["'`]?\s*[:=]\s*["'`]?\S+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
]

function passesLuhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i])
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

function hasCardNumber(text: string): boolean {
  const matches = text.match(/\b(?:\d[ -]?){13,19}\b/g)
  if (!matches) return false
  for (const candidate of matches) {
    const digits = candidate.replace(/\D/g, '')
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return true
    }
  }
  return false
}

export type BodyValidation =
  | { ok: true; body: string }
  | { ok: false; reason: 'invalid' | 'sensitive' }

/**
 * Validate and sanitize explicit memory body text before queueing, persistence, or logging.
 * Never returns rejected text or hashes in failure results.
 */
export function validateMemoryBody(raw: unknown): BodyValidation {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid' }
  if (CONTROL_CHAR_RE.test(raw)) return { ok: false, reason: 'invalid' }
  const body = raw.trim()
  if (!body || body.length > 1000) return { ok: false, reason: 'invalid' }
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(body)) return { ok: false, reason: 'sensitive' }
  }
  if (hasCardNumber(body)) return { ok: false, reason: 'sensitive' }
  return { ok: true, body }
}

const DESTINATION_RE = /^[a-zA-Z0-9._:/-]{2,128}$/

export function validateDestination(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!DESTINATION_RE.test(trimmed)) return undefined
  if (/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(trimmed)) return undefined
  return trimmed
}
