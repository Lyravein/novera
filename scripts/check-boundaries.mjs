import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs'])

const OPENCODE_ALLOWED_PREFIXES = ['src/adapters/', 'src/ui/', 'src/gui/']
const OPENCODE_ALLOWED_FILES = new Set([
  'src/server.ts',
  'src/tui.tsx',
  'src/gui.tsx',
  'src/rpc.ts',
])

const BUN_SQLITE_ALLOWED_FILES = new Set([
  'src/storage/index.ts',
  'src/storage/db.ts',
  'src/storage/backup-store.ts',
  'src/storage/continuity-store.ts',
  'src/storage/grants.ts',
  'src/storage/learning-procedures.ts',
  'src/storage/learning-store.ts',
  'src/storage/memory.ts',
  'src/storage/metrics-store.ts',
  'src/storage/private-memory.ts',
  'src/storage/project-relink.ts',
  'src/storage/scope.ts',
  'src/storage/skill-companions-store.ts',
  'src/storage/skill-store.ts',
])

function hasSourceExtension(name) {
  for (const ext of SOURCE_EXTENSIONS) {
    if (name.endsWith(ext)) return true
  }
  return false
}

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkSourceFiles(full, out)
    } else if (entry.isFile() && hasSourceExtension(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function stripComments(source) {
  let out = ''
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < n) {
        const c = source[i]
        out += c
        i++
        if (c === '\\' && i < n) {
          out += source[i]
          i++
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

function extractImportSpecifiers(source) {
  const clean = stripComments(source)
  const specifiers = []
  const patterns = [
    /(?:^|[;\n\r])\s*import\s+['"]([^'"]+)['"]/g,
    /(?:^|[;\n\r])\s*(?:import|export)\b[^;'"]*\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(clean)) !== null) {
      specifiers.push(match[1])
    }
  }
  return specifiers
}

function isOpencodeAllowed(relPath) {
  if (OPENCODE_ALLOWED_FILES.has(relPath)) return true
  return OPENCODE_ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix))
}

/**
 * Check `src/` module import boundaries.
 * Flags `@opencode/*` imports outside adapter/entry/UI layers and `bun:sqlite` imports
 * outside `src/storage/index.ts`, `src/storage/db.ts`, and legacy store files.
 */
export function checkImportBoundaries(repoRoot) {
  const srcDir = join(repoRoot, 'src')
  const files = walkSourceFiles(srcDir)
  const violations = []

  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).split(sep).join('/')
    const source = readFileSync(fullPath, 'utf8')
    const specifiers = extractImportSpecifiers(source)

    for (const specifier of specifiers) {
      if ((specifier === '@opencode' || specifier.startsWith('@opencode/')) && !isOpencodeAllowed(relPath)) {
        violations.push({
          file: relPath,
          specifier,
          reason: 'domain module must not import @opencode/*',
        })
      }
      if (specifier === 'bun:sqlite' && !BUN_SQLITE_ALLOWED_FILES.has(relPath)) {
        violations.push({
          file: relPath,
          specifier,
          reason: 'new modules must use SqliteDb instead of importing bun:sqlite directly',
        })
      }
    }
  }

  return violations
}

const isDirectCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectCli) {
  const violations = checkImportBoundaries(process.cwd())
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[boundary violation] ${v.file}: "${v.specifier}" (${v.reason})`)
    }
    process.exitCode = 1
  } else {
    console.log('Boundary check passed: 0 violations.')
  }
}
