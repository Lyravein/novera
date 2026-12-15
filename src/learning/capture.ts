import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export type VerifiedProjectFacts = {
  runner?: 'vitest' | 'jest' | 'pytest' | 'bun-test' | 'node-test' | 'cargo-test' | 'go-test'
  manager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'cargo' | 'go' | 'uv' | 'poetry'
}

const NPM_SUBCOMMANDS = new Set(['install', 'ci', 'test', 'run', 'exec', 'build', 'pack'])
const PNPM_SUBCOMMANDS = new Set(['install', 'add', 'test', 'run', 'exec', 'dlx', 'build', 'vitest', 'jest'])
const YARN_SUBCOMMANDS = new Set(['install', 'add', 'test', 'run', 'dlx', 'build', 'vitest', 'jest'])
const BUN_SUBCOMMANDS = new Set(['install', 'add', 'remove', 'run', 'x', 'build', 'test'])
const CARGO_SUBCOMMANDS = new Set(['build', 'check', 'test', 'clippy', 'fmt', 'run', 'add', 'update'])
const GO_SUBCOMMANDS = new Set(['build', 'test', 'vet', 'mod', 'run', 'generate'])
const UV_SUBCOMMANDS = new Set(['sync', 'add', 'remove', 'run', 'pip', 'lock'])
const POETRY_SUBCOMMANDS = new Set(['install', 'add', 'remove', 'run', 'lock', 'update'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_shell', 'terminal'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

export function stripBareQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0]
    const last = token[token.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return token.slice(1, -1)
    }
  }
  return token
}

export function exeName(token: string): string {
  const clean = stripBareQuotes(token)
  return clean.includes('/') ? basename(clean) : clean
}

export function tokenizeCommandSegments(command: string): string[][] {
  if (typeof command !== 'string' || !command.trim() || command.length > 4096) {
    return []
  }
  const out: string[][] = []
  const segments = command.split(/&&|\|\||[;|\n]/)
  for (const rawSegment of segments) {
    const trimmed = rawSegment.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    let idx = 0
    while (idx < tokens.length) {
      const tok = stripBareQuotes(tokens[idx])
      if (ENV_ASSIGN_RE.test(tok) || tok === 'env' || tok === 'command') {
        idx++
        continue
      }
      break
    }
    if (idx < tokens.length) {
      out.push(tokens.slice(idx))
    }
  }
  return out
}

export function deterministicUuid(namespace: string, key: string): string {
  const digest = createHash('sha256').update(`${namespace}\0${key}`).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function extractVerifiedProjectFacts(command: string): VerifiedProjectFacts {
  const segments = tokenizeCommandSegments(command)
  if (segments.length === 0) return {}

  const facts: VerifiedProjectFacts = {}

  for (const tokens of segments) {
    const cmd = exeName(tokens[0])
    const next = tokens.length > 1 ? exeName(tokens[1]) : undefined
    const third = tokens.length > 2 ? exeName(tokens[2]) : undefined
    const fourth = tokens.length > 3 ? exeName(tokens[3]) : undefined

    if (cmd === 'npm' && next && NPM_SUBCOMMANDS.has(next)) {
      facts.manager = 'npm'
    } else if (cmd === 'pnpm' && next && PNPM_SUBCOMMANDS.has(next)) {
      facts.manager = 'pnpm'
    } else if (cmd === 'yarn' && next && YARN_SUBCOMMANDS.has(next)) {
      facts.manager = 'yarn'
    } else if (cmd === 'bun' && next && BUN_SUBCOMMANDS.has(next)) {
      facts.manager = 'bun'
    } else if (cmd === 'cargo' && next && CARGO_SUBCOMMANDS.has(next)) {
      facts.manager = 'cargo'
    } else if (cmd === 'go' && next && GO_SUBCOMMANDS.has(next)) {
      facts.manager = 'go'
    } else if (cmd === 'uv' && next && UV_SUBCOMMANDS.has(next)) {
      facts.manager = 'uv'
    } else if (cmd === 'poetry' && next && POETRY_SUBCOMMANDS.has(next)) {
      facts.manager = 'poetry'
    }

    if (cmd === 'vitest' || cmd === 'jest' || cmd === 'pytest') {
      facts.runner = cmd
    } else if ((cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') && (next === 'vitest' || next === 'jest')) {
      facts.runner = next
    } else if (cmd === 'bun') {
      if (next === 'test') {
        facts.runner = 'bun-test'
      } else if (next === 'x' && (third === 'vitest' || third === 'jest')) {
        facts.runner = third
      }
    } else if (cmd === 'node' && next === '--test') {
      facts.runner = 'node-test'
    } else if (cmd === 'cargo' && next === 'test') {
      facts.runner = 'cargo-test'
    } else if (cmd === 'go' && next === 'test') {
      facts.runner = 'go-test'
    } else if (cmd === 'pnpm' || cmd === 'yarn' || cmd === 'npm') {
      if (next === 'vitest' || next === 'jest') {
        facts.runner = next
      } else if (next === 'exec') {
        const target = third === '--' ? fourth : third
        if (target === 'vitest' || target === 'jest') {
          facts.runner = target
        }
      }
    } else if ((cmd === 'python' || cmd === 'python3') && next === '-m' && third === 'pytest') {
      facts.runner = 'pytest'
    } else if ((cmd === 'uv' || cmd === 'poetry') && next === 'run' && third === 'pytest') {
      facts.runner = 'pytest'
    }
  }

  return facts
}

export function extractCommandFromToolInput(toolName: string, input: unknown): string | undefined {
  if (!SHELL_TOOLS.has(toolName.toLowerCase())) return undefined
  if (!input || typeof input !== 'object') return undefined
  const command = (input as { command?: unknown }).command
  return typeof command === 'string' ? command : undefined
}

export function isSuccessfulToolResult(status: string, result?: unknown): boolean {
  if (status !== 'completed') return false
  if (result && typeof result === 'object' && 'metadata' in result) {
    const meta = (result as { metadata?: unknown }).metadata
    if (meta && typeof meta === 'object') {
      const m = meta as { exit?: unknown; exitCode?: unknown }
      if (typeof m.exit === 'number' && Number.isFinite(m.exit)) return m.exit === 0
      if (typeof m.exitCode === 'number' && Number.isFinite(m.exitCode)) return m.exitCode === 0
    }
  }
  return true
}
