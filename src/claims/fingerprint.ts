import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { extractVerifiedProjectFacts } from '../learning/capture.js'

const FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'pyproject.toml', 'uv.lock', 'poetry.lock', 'pytest.ini', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum'] as const
const TEXT_MANIFESTS = new Set<string>(['package.json', 'pyproject.toml', 'pytest.ini', 'Cargo.toml', 'go.mod'])
const MAX_BYTES = 512 * 1024

export type RepoFingerprintResult = {
  fingerprint: string
  inferredFacts: { runner?: string; manager?: string }
  inspectedFiles: string[]
}

/** Remove comments and string bodies before recognizing manifest declarations. */
function declarationCode(text: string, syntax: 'toml' | 'go'): string {
  let output = ''
  let quote = ''
  let blockComment = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (blockComment) {
      if (text.startsWith('*/', i)) { blockComment = false; i++; output += ' ' }
      else if (char === '\n') output += '\n'
      continue
    }
    if (quote) {
      if (char === '\n') {
        if (quote.length === 1 && quote !== '`') throw new Error('Invalid manifest string')
        output += '\n'
      }
      if (text.startsWith(quote, i)) { i += quote.length - 1; quote = ''; continue }
      if (char === '\\' && quote.startsWith('"')) {
        if (quote.length === 1 && text[i + 1] === '\n') throw new Error('Invalid manifest string')
        if (text[i + 1] === '\n') output += '\n'
        i++
      }
      continue
    }
    if (syntax === 'toml' && char === '#' || syntax === 'go' && text.startsWith('//', i)) {
      const end = text.indexOf('\n', i)
      if (end < 0) break
      i = end - 1
      continue
    }
    if (syntax === 'go' && text.startsWith('/*', i)) { blockComment = true; i++; output += ' '; continue }
    if (char === '"' || char === "'" || syntax === 'go' && char === '`') {
      const triple = char.repeat(3)
      quote = syntax === 'toml' && text.startsWith(triple, i) ? triple : char
      i += quote.length - 1
      output += '__str__'
      continue
    }
    output += char
  }
  if (quote || blockComment) throw new Error('Invalid manifest syntax')
  return output
}

function tomlSections(text: string): Set<string> {
  const sections = new Set<string>()
  let depth = 0
  for (const raw of declarationCode(text, 'toml').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (!depth && line.startsWith('[')) {
      if (!/^\[\[?[a-zA-Z0-9_.-]+\]\]?$/.test(line) || line.startsWith('[[') !== line.endsWith(']]')) throw new Error('Invalid manifest table')
      sections.add(line)
      continue
    }
    if (!depth && !/^[a-zA-Z0-9_.-]+\s*=\s*(?:__str__|true\b|false\b|[+-]?(?:[0-9]|inf\b|nan\b)|[\[{])/.test(line)) throw new Error('Ambiguous manifest declaration')
    if (!depth) {
      const value = line.slice(line.indexOf('=') + 1).trim()
      if (!value.startsWith('[') && !value.startsWith('{') &&
          !/^(?:__str__|true|false|[+-]?(?:inf|nan|0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)|[0-9]{4}-[0-9:TtZz+. -]+)$/.test(value)) throw new Error('Ambiguous manifest value')
    }
    for (const char of line) {
      if (char === '[' || char === '{') depth++
      if (char === ']' || char === '}') depth--
      if (depth < 0) throw new Error('Invalid manifest brackets')
    }
  }
  if (depth) throw new Error('Invalid manifest brackets')
  return sections
}

function hasGoModule(text: string): boolean {
  let module = false
  let block = false
  for (const raw of declarationCode(text, 'go').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (block) {
      if (line === ')') block = false
      else if (/[()]/.test(line)) throw new Error('Ambiguous Go manifest')
      continue
    }
    if (/^module[ \t]+[a-zA-Z0-9][a-zA-Z0-9._~\/-]*$/.test(line)) {
      if (module) throw new Error('Ambiguous Go module')
      module = true
    } else if (/^(?:go|toolchain|godebug|require|exclude|replace|retract|tool|use)[ \t]+\S/.test(line)) {
      if (line.endsWith('(')) block = true
    } else throw new Error('Ambiguous Go manifest')
  }
  if (block) throw new Error('Unclosed Go manifest block')
  return module
}

/** Inspect fixed manifest names only, without following links or retaining contents. */
export function computeRepoFingerprint(worktree: string): RepoFingerprintResult {
  const root = realpathSync(worktree)
  const hash = createHash('sha256')
  const inspectedFiles: string[] = []
  const runners = new Set<string>()
  const managers = new Set<string>()
  let declaredJsManager: string | undefined
  const jsLocks = new Set<string>()
  for (const name of FILES) {
    const path = join(root, name)
    let stat
    try { stat = lstatSync(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Manifest unavailable')
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error('Unsafe manifest')
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    let text = ''
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size > MAX_BYTES) throw new Error('Manifest changed')
      if (TEXT_MANIFESTS.has(name)) {
        const data = Buffer.alloc(before.size + 1)
        const read = readSync(fd, data, 0, data.length, 0)
        const after = fstatSync(fd)
        if (read !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('Manifest changed')
        const bytes = data.subarray(0, read)
        hash.update(name).update('\0').update(bytes).update('\0')
        text = bytes.toString('utf8')
      } else {
        hash.update(name).update('\0').update(`${before.size}:${before.mtimeMs}`).update('\0')
      }
    } finally { closeSync(fd) }
    inspectedFiles.push(name)
    if (name === 'package.json') {
      let pkg: unknown
      try { pkg = JSON.parse(text) } catch { throw new Error('Invalid manifest') }
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('Invalid manifest')
      const parsed = pkg as { packageManager?: unknown; scripts?: { test?: unknown } }
      if (typeof parsed.packageManager === 'string') declaredJsManager = /^(npm|pnpm|yarn|bun)@[^\s]+$/.exec(parsed.packageManager)?.[1]
      if (parsed.scripts && typeof parsed.scripts === 'object' && typeof parsed.scripts.test === 'string') {
        const runner = extractVerifiedProjectFacts(parsed.scripts.test).runner
        if (runner) runners.add(runner)
      }
    }
    if (name === 'package-lock.json') jsLocks.add('npm')
    if (name === 'pnpm-lock.yaml') jsLocks.add('pnpm')
    if (name === 'yarn.lock') jsLocks.add('yarn')
    if (name === 'bun.lock' || name === 'bun.lockb') jsLocks.add('bun')
    if (name === 'pytest.ini' || (name === 'pyproject.toml' && [...tomlSections(text)].some(section => section === '[tool.pytest]' || section === '[tool.pytest.ini_options]'))) runners.add('pytest')
    if (name === 'uv.lock') managers.add('uv')
    if (name === 'poetry.lock') managers.add('poetry')
    if (name === 'Cargo.toml' && [...tomlSections(text)].some(section => section === '[package]' || section === '[workspace]')) { runners.add('cargo-test'); managers.add('cargo') }
    if (name === 'go.mod' && hasGoModule(text)) { runners.add('go-test'); managers.add('go') }
  }
  if (!inspectedFiles.length) throw new Error('No manifests available')
  if (declaredJsManager) managers.add(declaredJsManager)
  else for (const manager of jsLocks) managers.add(manager)
  const inferredFacts: RepoFingerprintResult['inferredFacts'] = {}
  if (runners.size === 1) inferredFacts.runner = [...runners][0]
  if (managers.size === 1) inferredFacts.manager = [...managers][0]
  return { fingerprint: hash.digest('hex'), inferredFacts, inspectedFiles }
}
