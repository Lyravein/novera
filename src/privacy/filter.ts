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

const NATURAL_CREDENTIAL_RE =
  /\b(kata\s+sandi|sandi|password|passwd|passphrase|api\s+key|apikey|kunci\s+api|kunci\s+rahasia|secret\s+key|access\s+key|access\s+token|refresh\s+token|auth\s+token|bearer\s+token|session\s+token|private\s+key|client\s+secret|kredensial|credential|token|secret)(nya|ku|mu)?\b/gi
const NATURAL_PIN_RE = /\b(pin|otp|cvv|cvc)(nya|ku|mu)?\b/gi
const NIK_KEYWORD_RE = /\b(?:nik|no\.?\s*ktp|nomor\s+ktp)(?:nya|ku|mu)?\b/gi
const NPWP_KEYWORD_RE = /\bnpwp(?:nya|ku|mu)?\b/gi
const PROSE_STOPWORDS = new Set([
  'in', 'is', 'are', 'or', 'and', 'the', 'for', 'to', 'of', 'with', 'from', 'into', 'via',
  'di', 'ke', 'dari', 'dan', 'atau', 'untuk', 'dengan', 'yang', 'tidak', 'jangan', 'bukan',
  'adalah', 'yaitu', 'itu', 'ini', 'sudah', 'belum', 'harus', 'bisa', 'akan', 'masih', 'perlu',
  'was', 'were', 'will', 'must', 'should', 'can', 'not',
  'hashing', 'hash', 'storage', 'rotation', 'policy', 'policies', 'variable', 'variables',
  'env', 'environment', 'file', 'files', 'manager', 'prompt', 'prompts', 'header', 'headers',
  'budget', 'count', 'counts', 'limit', 'limits', 'usage', 'window', 'size', 'length',
  'estimate', 'estimates', 'filter', 'filters', 'scanner', 'scanning', 'check', 'checks',
  'detection', 'leak', 'leaks', 'redaction', 'validation', 'expired', 'revoked', 'scope', 'scopes',
  'auth', 'refresh', 'access', 'bearer', 'session',
])

function stripTrailingPunct(token: string): string {
  return token.replace(/^["'`([{]+|["'`)\]},.;:!?]+$/g, '')
}

function hasNaturalLanguageSecret(body: string): boolean {
  for (const m of body.matchAll(NIK_KEYWORD_RE)) {
    const idx = (m.index ?? 0) + m[0].length
    const compact = body.slice(idx, idx + 64).replace(/[\s-]+/g, '')
    if (/\d{16}/.test(compact)) return true
  }

  for (const m of body.matchAll(NPWP_KEYWORD_RE)) {
    const idx = (m.index ?? 0) + m[0].length
    const compact = body.slice(idx, idx + 64).replace(/[\s.-]+/g, '')
    if (/\d{15,16}/.test(compact)) return true
  }

  for (const m of body.matchAll(NATURAL_PIN_RE)) {
    const kind = m[1].toLowerCase()
    const idx = (m.index ?? 0) + m[0].length
    const rawSlice = body.slice(idx, idx + 48)
    const sentenceEnd = rawSlice.search(/[\n.!?;]/)
    const trailing = sentenceEnd === -1 ? rawSlice : rawSlice.slice(0, sentenceEnd)
    if (kind === 'pin' && /^\s*(?:version|versions|dependency|dependencies|package|packages|node|bun|sdk)\b/i.test(trailing)) {
      continue
    }
    if ((kind === 'cvv' || kind === 'cvc') && /\b\d{3,4}\b/.test(trailing)) return true
    if ((kind === 'pin' || kind === 'otp') && /\b\d{4,8}\b/.test(trailing)) return true
  }

  for (const m of body.matchAll(NATURAL_CREDENTIAL_RE)) {
    const hasNya = Boolean(m[2])
    const idx = (m.index ?? 0) + m[0].length
    const rawSlice = body.slice(idx, idx + 80)
    const sentenceEnd = rawSlice.search(/[\n.!?;]/)
    const trailing = sentenceEnd === -1 ? rawSlice : rawSlice.slice(0, sentenceEnd)

    if (/^\s*[:=]\s*["'`]?[^\s,;'"`]{3,}/.test(trailing)) return true

    const words = trailing.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) continue

    const first = stripTrailingPunct(words[0])
    if (hasNya && first.length >= 3 && !PROSE_STOPWORDS.has(first.toLowerCase())) {
      return true
    }

    for (let i = 0; i < Math.min(words.length, 4); i++) {
      const clean = stripTrailingPunct(words[i])
      const lower = clean.toLowerCase()
      if (clean.length >= 6 && (/\d/.test(clean) || /[_-]/.test(clean)) && !PROSE_STOPWORDS.has(lower)) {
        return true
      }
      const isConnector = lower === 'adalah' || lower === 'yaitu' || lower === 'is' || lower === '=' || lower === ':'
      const isPossessive = lower === 'saya' || lower === 'ku' || lower === 'aku' || lower === 'my' || lower === 'our' || lower === 'admin'
      if ((isConnector || isPossessive) && i + 1 < words.length) {
        const nextClean = stripTrailingPunct(words[i + 1])
        const nextLower = nextClean.toLowerCase()
        if (nextClean.length >= 4 && !PROSE_STOPWORDS.has(nextLower)) {
          return true
        }
      }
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
  if (hasNaturalLanguageSecret(body)) return { ok: false, reason: 'sensitive' }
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
