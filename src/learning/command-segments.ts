import { basename } from 'node:path'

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

function parseDelimiterWord(line: string, start: number): { name: string; next: number } | null {
  let index = start
  let name = ''
  while (index < line.length) {
    const ch = line[index]
    if (/\s/.test(ch) || ';|&<>()'.includes(ch)) break
    if (ch === "'") {
      const end = line.indexOf("'", index + 1)
      if (end < 0) return null
      name += line.slice(index + 1, end)
      index = end + 1
      continue
    }
    if (ch === '"') {
      index++
      let closed = false
      while (index < line.length) {
        if (line[index] === '\\' && index + 1 < line.length) {
          name += line[index + 1]
          index += 2
          continue
        }
        if (line[index] === '"') {
          index++
          closed = true
          break
        }
        name += line[index++]
      }
      if (!closed) return null
      continue
    }
    if (ch === '\\') {
      if (index + 1 >= line.length) return null
      name += line[index + 1]
      index += 2
      continue
    }
    if (!/[A-Za-z0-9_.:/-]/.test(ch)) return null
    name += ch
    index++
  }
  return { name, next: index }
}

type HeredocDelimiter = { name: string; stripTabs: boolean }

function parseHeredocDelimiters(line: string): HeredocDelimiter[] | null {
  const delimiters: HeredocDelimiter[] = []
  let index = 0
  let quote: '"' | "'" | null = null
  while (index < line.length) {
    const ch = line[index]
    if (quote) {
      if (ch === '\\' && quote === '"' && index + 1 < line.length) {
        index += 2
        continue
      }
      if (ch === quote) quote = null
      index++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      index++
      continue
    }
    if (ch === '\\' && index + 1 < line.length) {
      index += 2
      continue
    }
    if (ch === '#' && (index === 0 || /\s/.test(line[index - 1]) || ';|&()'.includes(line[index - 1]))) {
      break
    }
    if (ch === '<' && line[index + 1] === '<') {
      if (line[index + 2] === '<') return null
      index += 2
      let stripTabs = false
      if (line[index] === '-') {
        stripTabs = true
        index++
      }
      while (line[index] === ' ' || line[index] === '\t') index++
      const parsed = parseDelimiterWord(line, index)
      if (!parsed || !parsed.name) return null
      delimiters.push({ name: parsed.name, stripTabs })
      index = parsed.next
      continue
    }
    index++
  }
  if (quote) return null
  return delimiters
}

function stripHeredocBodies(command: string): string | null {
  if (!command.includes('<<')) return command
  const lines = command.split('\n')
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index++]
    const delimiters = parseHeredocDelimiters(line)
    if (delimiters === null) return null
    out.push(line)
    for (const delimiter of delimiters) {
      let closed = false
      while (index < lines.length) {
        const candidate = lines[index++]
        const normalized = delimiter.stripTabs ? candidate.replace(/^\t+/, '') : candidate
        if (normalized === delimiter.name) {
          closed = true
          break
        }
      }
      if (!closed) return null
    }
  }
  return out.join('\n')
}

export function tokenizeCommandSegments(command: string): string[][] {
  if (typeof command !== 'string' || !command.trim() || command.length > 4096) {
    return []
  }
  const source = stripHeredocBodies(command)
  if (source === null) return []
  const out: string[][] = []
  let tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null

  const pushToken = () => {
    if (inToken) {
      tokens.push(current)
      current = ''
      inToken = false
    }
  }
  const pushSegment = () => {
    pushToken()
    let start = 0
    while (start < tokens.length) {
      const token = stripBareQuotes(tokens[start])
      if (ENV_ASSIGN_RE.test(token) || token === 'env' || token === 'command') start++
      else break
    }
    if (start < tokens.length) out.push(tokens.slice(start))
    tokens = []
  }

  for (let index = 0; index < source.length; index++) {
    const ch = source[index]
    if (quote === "'") {
      if (ch === "'") quote = null
      else {
        current += ch
        inToken = true
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        inToken = true
      } else if (ch === '\\' && index + 1 < source.length) {
        current += source[++index]
        inToken = true
      } else {
        current += ch
        inToken = true
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\' && index + 1 < source.length) {
      current += source[++index]
      inToken = true
      continue
    }
    if (ch === '#' && !inToken) {
      while (index + 1 < source.length && source[index + 1] !== '\n') index++
      continue
    }
    if (ch === '\n') {
      if (inToken || tokens.length > 0) {
        const remainder = source.slice(index + 1)
        if (remainder.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('#'))) return []
      }
      pushSegment()
      continue
    }
    if (ch === ';' || ch === '|') return []
    if (ch === '&') {
      if (source[index + 1] === '&') {
        pushSegment()
        index++
        continue
      }
      if (source[index - 1] === '>' || source[index - 1] === '<' || source[index + 1] === '>') {
        current += ch
        inToken = true
        continue
      }
      return []
    }
    if (/\s/.test(ch)) {
      pushToken()
      continue
    }
    current += ch
    inToken = true
  }
  pushSegment()
  return out
}
