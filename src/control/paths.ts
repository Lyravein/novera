import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const DESCRIPTOR_NAME_RE = /^(\d+)-[0-9a-f]{16}\.json$/
const SOCKET_NAME_RE = /^n-[0-9a-f]{16}\.sock$/

export function controlRuntimeDir(): string {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
    throw new Error('Unsupported platform for local control IPC')
  }
  const { XDG_RUNTIME_DIR, XDG_DATA_HOME, HOME } = process.env
  const dir = XDG_RUNTIME_DIR && isAbsolute(XDG_RUNTIME_DIR)
    ? join(XDG_RUNTIME_DIR, 'novera')
    : XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME)
      ? join(XDG_DATA_HOME, 'novera', 'run')
      : HOME && isAbsolute(HOME)
        ? join(HOME, '.local', 'share', 'novera', 'run')
        : undefined
  if (!dir) throw new Error('Missing runtime directory')

  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe control runtime directory')
  }
  return dir
}

export function descriptorPath(runtimeDir: string, pid: number, canonicalDirectory: string): string {
  const hash = createHash('sha256').update(canonicalDirectory).digest('hex').slice(0, 16)
  return join(runtimeDir, `${pid}-${hash}.json`)
}

export function socketPath(runtimeDir: string, channelId: string): string {
  if (!/^[0-9a-f]{16}$/.test(channelId)) throw new Error('Invalid channel ID')
  const file = join(runtimeDir, `n-${channelId}.sock`)
  if (Buffer.byteLength(file) >= 100) {
    throw new Error('Control socket path exceeds AF_UNIX limit')
  }
  return file
}

export function isSocketName(name: unknown): name is string {
  return typeof name === 'string' && SOCKET_NAME_RE.test(name)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function pruneStaleDescriptors(runtimeDir: string): void {
  let entries: string[]
  try {
    entries = readdirSync(runtimeDir)
  } catch {
    return
  }
  for (const name of entries) {
    const match = DESCRIPTOR_NAME_RE.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid)) continue
    const descFile = join(runtimeDir, name)
    try {
      const raw = JSON.parse(readFileSync(descFile, 'utf8')) as { socket?: unknown }
      if (isSocketName(raw?.socket)) {
        rmSync(join(runtimeDir, raw.socket), { force: true })
      }
    } catch {
      // Ignore unreadable stale descriptor JSON.
    }
    rmSync(descFile, { force: true })
  }
}
