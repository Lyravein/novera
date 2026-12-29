import { createHash } from 'node:crypto'
import { exeName, stripBareQuotes, tokenizeCommandSegments } from './command-segments.js'

export { exeName, stripBareQuotes, tokenizeCommandSegments }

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
const INSTALL_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['install', 'ci']),
  pnpm: new Set(['install', 'add', 'remove']),
  yarn: new Set(['install', 'add', 'remove']),
  bun: new Set(['install', 'add', 'remove']),
  cargo: new Set(['add', 'update']),
  go: new Set(['mod']),
  uv: new Set(['sync', 'add', 'remove', 'pip']),
  poetry: new Set(['install', 'add', 'remove']),
}
const SAFE_MANAGER_SUBCOMMANDS = new Set(['build', 'check', 'clippy', 'fmt', 'vet'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_shell', 'terminal'])

export function deterministicUuid(namespace: string, key: string): string {
  const digest = createHash('sha256').update(`${namespace}\0${key}`).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

const RUNNER_NAMES = new Set(['vitest', 'jest', 'pytest'])
const QUERY_FLAGS = new Set(['--version', '-V', '--help', '-h'])
const OPTION_VALUE_FLAGS = new Set([
  '-p', '--package', '-c', '--call', '--cache', '--registry', '--userconfig', '--prefix',
  '--workspace', '-w', '-C', '--dir', '--filter', '-F', '--filter-prod', '--shell',
  '--script-shell', '--node-options', '--loglevel', '--location', '--tag', '--otp',
  '--omit', '--include', '--save-prefix', '--sso-type', '--cwd', '--reporter',
  '--workspace-concurrency', '--config-dir', '--config',
  '--with', '--with-editable', '--with-requirements', '--extra', '--group', '--only-group',
  '--python', '--python-platform', '--project', '--directory', '--env-file', '--cache-dir',
  '--refresh-package', '--index-url', '--default-index', '--find-links',
])
const OPTION_BOOLEAN_FLAGS = new Set([
  '--yes', '-y', '--quiet', '-q', '--silent', '--no-install', '--ignore-scripts',
  '--verbose', '--dry-run', '--offline', '--prefer-offline', '--no-audit', '--no-fund',
  '--prod', '--production', '--dev', '--save', '--save-dev', '--global', '-g',
  '--no-project', '--all-extras', '--all-groups', '--no-dev', '--no-default-groups',
  '--locked', '--frozen', '--isolated', '--no-sync', '--refresh', '--reinstall',
  '--no-cache', '--no-env-file', '--gui-script',
])

function hasQueryFlag(tokens: readonly string[], from: number): boolean {
  for (let index = from; index < tokens.length; index++) {
    if (QUERY_FLAGS.has(stripBareQuotes(tokens[index]))) return true
  }
  return false
}

const NODE_OPTION_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions',
  '--input-type', '--env-file', '--env-file-if-exists', '--test-reporter', '--test-reporter-destination',
  '--test-name-pattern', '--test-timeout', '--test-concurrency', '--test-shard',
  '--max-old-space-size', '--max-semi-space-size', '--stack-size', '--inspect-port',
  '--watch-path', '--title', '--diagnostic-dir', '--redirect-warnings', '--icu-data-dir',
  '--openssl-config', '--tls-cipher-list', '--experimental-default-type',
])

function isNodeTestCommand(tokens: readonly string[]): boolean {
  let found = false
  for (let index = 1; index < tokens.length; index++) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') return found
    if (token === '-e' || token === '--eval' || token === '-p' || token === '--print' ||
        token.startsWith('--eval=') || token.startsWith('--print=')) return false
    if (!token.startsWith('-') || token === '-') return found
    if (token === '--test') {
      found = true
      continue
    }
    if (!token.includes('=') && NODE_OPTION_VALUE_FLAGS.has(token)) {
      index++
      if (index >= tokens.length) return false
    }
  }
  return found
}

const RUNNER_INFO_ONLY_FLAGS = new Set([
  'help', 'version', 'debug', 'showconfig', 'collectonly', 'co', 'list', 'listtests',
  'fixtures', 'fixturespertest', 'funcargs', 'clearcache', 'cacheshow', 'setupplan', 'setuponly',
  'markers', 'norun',
])
const RUNNER_VALUE_FLAGS = new Set([
  'require', 'import', 'loader', 'c', 'config', 'configdir', 'dir', 'root', 'mode', 'reporter',
  'outputfile', 'workspace', 'project', 'environment', 'testnamepattern', 't', 'filter',
  'filterprod', 'maxworkers', 'minworkers', 'pool', 'shard', 'sequence', 'cachedirectory',
  'testreporter', 'testreporterdestination', 'testtimeout', 'testconcurrency', 'testshard',
  'maxoldspacesize', 'maxsemispacesize', 'stacksize', 'shell',
])

function runnerFlagKey(token: string): string | undefined {
  const clean = stripBareQuotes(token)
  if (!clean.startsWith('-') || clean === '-' || clean === '--') return undefined
  const long = clean.startsWith('--')
  const body = (long ? clean.slice(2) : clean.slice(1)).split('=')[0]
  if (!body) return undefined
  const canonical = body.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[-_]/g, '')
  return long ? canonical.toLowerCase() : canonical
}

function isInfoOnlyRunnerFlag(runner: NonNullable<VerifiedProjectFacts['runner']>, token: string): boolean {
  const key = runnerFlagKey(token)
  if (!key) return false
  if (RUNNER_INFO_ONLY_FLAGS.has(key.toLowerCase())) return true
  if (key === 'h' || key === 'V') return true
  return (runner === 'jest' || runner === 'vitest') && key === 'v'
}

function isListingRunner(runner: NonNullable<VerifiedProjectFacts['runner']>, tokens: readonly string[], from: number): boolean {
  for (let index = from; index < tokens.length; index++) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') break
    if (isInfoOnlyRunnerFlag(runner, token)) return true
  }
  let index = from
  let firstPositional: string | undefined
  while (index < tokens.length) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') break
    if (token.startsWith('-') && token !== '-') {
      if (isInfoOnlyRunnerFlag(runner, token)) return true
      const key = runnerFlagKey(token)
      if (!token.includes('=') && key && RUNNER_VALUE_FLAGS.has(key.toLowerCase())) index += 2
      else index += 1
      continue
    }
    if (runner === 'vitest' && firstPositional === undefined) firstPositional = token
    index += 1
  }
  return runner === 'vitest' && firstPositional === 'list'
}

function parsePositional(
  tokens: readonly string[],
  from: number,
  valueFlags: ReadonlySet<string>,
): { name: string; index: number } | undefined {
  let index = from
  while (index < tokens.length) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') {
      index++
      break
    }
    if (token.startsWith('-')) {
      index++
      if (token.includes('=')) continue
      if (valueFlags.has(token)) {
        index++
        continue
      }
      if (OPTION_BOOLEAN_FLAGS.has(token) || QUERY_FLAGS.has(token)) continue
      return undefined
    }
    return { name: exeName(tokens[index]), index }
  }
  return index < tokens.length ? { name: exeName(tokens[index]), index } : undefined
}

type Manager = NonNullable<VerifiedProjectFacts['manager']>

const MANAGER_SUBCOMMAND_SETS: Readonly<Record<Manager, ReadonlySet<string>>> = {
  npm: NPM_SUBCOMMANDS,
  pnpm: PNPM_SUBCOMMANDS,
  yarn: YARN_SUBCOMMANDS,
  bun: BUN_SUBCOMMANDS,
  cargo: CARGO_SUBCOMMANDS,
  go: GO_SUBCOMMANDS,
  uv: UV_SUBCOMMANDS,
  poetry: POETRY_SUBCOMMANDS,
}

function isMetadataOption(token: string): boolean {
  const name = token.split('=')[0]
  return QUERY_FLAGS.has(name) || name === '--dry-run' || name === '--list' ||
    name === '--listTests' || name === '--collect-only' || name === '--co'
}

function hasMetadataOption(tokens: readonly string[], from: number): boolean {
  for (let index = from; index < tokens.length; index++) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') break
    if (isMetadataOption(token)) return true
  }
  return false
}

function parseManagerSubcommand(tokens: readonly string[], from: number): { name: string; index: number } | undefined {
  let index = from
  while (index < tokens.length) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') return undefined
    if (token.startsWith('-') && token !== '-') {
      const name = token.split('=')[0]
      if (isMetadataOption(token)) return undefined
      if (token.includes('=')) {
        if (!OPTION_VALUE_FLAGS.has(name) && !OPTION_BOOLEAN_FLAGS.has(name)) return undefined
        index += 1
        continue
      }
      if (OPTION_VALUE_FLAGS.has(token)) {
        if (index + 1 >= tokens.length) return undefined
        index += 2
        continue
      }
      if (OPTION_BOOLEAN_FLAGS.has(token)) {
        index += 1
        continue
      }
      return undefined
    }
    return { name: exeName(tokens[index]), index }
  }
  return undefined
}

function validateInstallTail(tokens: readonly string[], from: number, requiredFirst?: readonly string[]): boolean {
  let index = from
  let first: string | undefined
  let optionsEnded = false
  while (index < tokens.length) {
    const token = stripBareQuotes(tokens[index])
    if (!optionsEnded && token === '--') {
      optionsEnded = true
      index += 1
      continue
    }
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      const name = token.split('=')[0]
      if (isMetadataOption(token)) return false
      if (token.includes('=')) {
        if (!OPTION_VALUE_FLAGS.has(name) && !OPTION_BOOLEAN_FLAGS.has(name)) return false
        index += 1
        continue
      }
      if (OPTION_VALUE_FLAGS.has(token)) {
        if (index + 1 >= tokens.length) return false
        index += 2
        continue
      }
      if (OPTION_BOOLEAN_FLAGS.has(token)) {
        index += 1
        continue
      }
      return false
    }
    if (first === undefined) first = exeName(tokens[index])
    index += 1
  }
  return !requiredFirst || (first !== undefined && requiredFirst.includes(first))
}

function nextPositionalName(tokens: readonly string[], from: number): string | undefined {
  let index = from
  while (index < tokens.length) {
    const token = stripBareQuotes(tokens[index])
    if (token === '--') return undefined
    if (token.startsWith('-') && token !== '-') {
      if (token.includes('=')) {
        index += 1
      } else if (OPTION_VALUE_FLAGS.has(token)) {
        index += 2
      } else {
        index += 1
      }
      continue
    }
    return exeName(tokens[index])
  }
  return undefined
}

export function verifiedManagerInvocation(
  tokens: readonly string[],
  hasRunner = false,
): { manager: Manager; kind: 'install' | 'action' } | undefined {
  const cmd = exeName(tokens[0] ?? '')
  if (!Object.hasOwn(MANAGER_SUBCOMMAND_SETS, cmd)) return undefined
  const manager = cmd as Manager
  const managerSet = MANAGER_SUBCOMMAND_SETS[manager]
  const sub = parseManagerSubcommand(tokens, 1)
  if (!sub || !managerSet.has(sub.name)) return undefined
  if (hasMetadataOption(tokens, sub.index + 1)) return undefined
  if (INSTALL_SUBCOMMANDS[manager]?.has(sub.name)) {
    const required = manager === 'uv' && sub.name === 'pip' ? ['install', 'sync'] :
      manager === 'go' && sub.name === 'mod' ? ['download', 'tidy'] : undefined
    return validateInstallTail(tokens, sub.index + 1, required)
      ? { manager, kind: 'install' }
      : undefined
  }
  if (hasRunner || SAFE_MANAGER_SUBCOMMANDS.has(sub.name) ||
      (sub.name === 'run' && nextPositionalName(tokens, sub.index + 1) === 'build')) {
    return { manager, kind: 'action' }
  }
  return undefined
}

export function extractVerifiedProjectFacts(command: string): VerifiedProjectFacts {
  const segments = tokenizeCommandSegments(command)
  if (segments.length === 0) return {}

  const facts: VerifiedProjectFacts = {}
  const runners = new Set<NonNullable<VerifiedProjectFacts['runner']>>()

  const runnerAllowed = segments.length === 1
  for (const tokens of segments) {
    const cmd = exeName(tokens[0])
    const sub = parsePositional(tokens, 1, OPTION_VALUE_FLAGS)
    let runner: VerifiedProjectFacts['runner']
    let runnerIndex = -1
    if (runnerAllowed && !hasQueryFlag(tokens, 1)) {
      if (RUNNER_NAMES.has(cmd)) {
        runner = cmd as VerifiedProjectFacts['runner']
        runnerIndex = 0
      } else if (cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') {
        const target = parsePositional(tokens, 1, OPTION_VALUE_FLAGS)
        if (target && RUNNER_NAMES.has(target.name)) {
          runner = target.name as VerifiedProjectFacts['runner']
          runnerIndex = target.index
        }
      } else if (cmd === 'bun') {
        if (sub?.name === 'test') {
          runner = 'bun-test'
          runnerIndex = sub.index
        } else if (sub?.name === 'x') {
          const target = parsePositional(tokens, sub.index + 1, OPTION_VALUE_FLAGS)
          if (target && RUNNER_NAMES.has(target.name)) {
            runner = target.name as VerifiedProjectFacts['runner']
            runnerIndex = target.index
          }
        }
      } else if (cmd === 'node') {
        if (isNodeTestCommand(tokens)) runner = 'node-test'
      } else if (cmd === 'cargo' && sub?.name === 'test') {
        runner = 'cargo-test'
        runnerIndex = sub.index
      } else if (cmd === 'go' && sub?.name === 'test') {
        runner = 'go-test'
        runnerIndex = sub.index
      } else if (cmd === 'python' || cmd === 'python3' || cmd === 'py') {
        let moduleIndex = -1
        for (let index = 1; index < tokens.length; index++) {
          const token = stripBareQuotes(tokens[index])
          if (token === '-m') {
            moduleIndex = index
            break
          }
          if (token === '-W' || token === '-X' || token === '--check-hash-based-pycs') {
            index++
            continue
          }
          // Only skip options that cannot execute a script, select a module or exit early.
          if (/^-[bBdEIOPqsSuvx]+$/.test(token) || /^-[WX].+/.test(token)) continue
          if (cmd === 'py' && /^-3(?:\.\d+)?$/.test(token)) continue
          break
        }
        if (moduleIndex > 0 && tokens[moduleIndex + 1] === 'pytest') {
          runner = 'pytest'
          runnerIndex = moduleIndex + 1
        }
      } else if (cmd === 'uv' || cmd === 'poetry' || cmd === 'pipx') {
        if (sub?.name === 'run') {
          const target = parsePositional(tokens, sub.index + 1, OPTION_VALUE_FLAGS)
          if (target && RUNNER_NAMES.has(target.name)) {
            runner = target.name as VerifiedProjectFacts['runner']
            runnerIndex = target.index
          }
        }
      } else if (cmd === 'pnpm' || cmd === 'yarn' || cmd === 'npm') {
        if (sub && RUNNER_NAMES.has(sub.name)) {
          runner = sub.name as VerifiedProjectFacts['runner']
          runnerIndex = sub.index
        } else if (sub && (sub.name === 'exec' || (sub.name === 'dlx' && cmd !== 'npm'))) {
          const target = parsePositional(tokens, sub.index + 1, OPTION_VALUE_FLAGS)
          if (target && RUNNER_NAMES.has(target.name)) {
            runner = target.name as VerifiedProjectFacts['runner']
            runnerIndex = target.index
          }
        }
      }

      if (runner && runnerIndex >= 0 && isListingRunner(runner, tokens, runnerIndex + 1)) runner = undefined
      if (runner) runners.add(runner)
    }

    const invocation = verifiedManagerInvocation(tokens, runner !== undefined)
    if (invocation) facts.manager = invocation.manager
  }

  if (runners.size === 1) facts.runner = [...runners][0]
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
