import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  ensureOwnerDirectory,
  isSupportedDataPlatform,
  resolveControlRuntimeDirPath,
} from '../storage/fs-guard.js'

const DESCRIPTOR_NAME_RE = /^(\d+)-[0-9a-f]{16}\.json$/
const CHANNEL_ID_RE = /^[0-9a-f]{16}$/
const SOCKET_NAME_RE = /^n-[0-9a-f]{16}\.sock$/
const NAMED_PIPE_RE = /^\\\\\.\\pipe\\novera-[0-9a-f]{16}$/

export function controlRuntimeDir(): string {
  if (!isSupportedDataPlatform(process.platform)) {
    throw new Error('Unsupported platform for local control IPC')
  }
  if (process.platform === 'linux' && typeof process.getuid !== 'function') {
    throw new Error('Unsupported platform for local control IPC')
  }
  const dir = resolveControlRuntimeDirPath()
  if (!dir) throw new Error('Missing runtime directory')
  ensureOwnerDirectory(dir, 'Unsafe control runtime directory')
  return dir
}

export function descriptorPath(runtimeDir: string, pid: number, canonicalDirectory: string): string {
  const hash = createHash('sha256').update(canonicalDirectory).digest('hex').slice(0, 16)
  return join(runtimeDir, `${pid}-${hash}.json`)
}

export function socketPath(runtimeDir: string, channelId: string): string {
  if (!CHANNEL_ID_RE.test(channelId)) throw new Error('Invalid channel ID')
  const file = join(runtimeDir, `n-${channelId}.sock`)
  if (Buffer.byteLength(file) >= 100) {
    throw new Error('Control socket path exceeds AF_UNIX limit')
  }
  return file
}

export function pipePath(channelId: string): string {
  if (!CHANNEL_ID_RE.test(channelId)) throw new Error('Invalid channel ID')
  return `\\\\.\\pipe\\novera-${channelId}`
}

export function controlEndpoint(
  runtimeDir: string,
  channelId: string,
  platform: string = process.platform,
): { endpoint: string; descriptorSocket: string; isNamedPipe: boolean } {
  if (platform === 'win32') {
    const pipe = pipePath(channelId)
    return { endpoint: pipe, descriptorSocket: pipe, isNamedPipe: true }
  }
  return {
    endpoint: socketPath(runtimeDir, channelId),
    descriptorSocket: `n-${channelId}.sock`,
    isNamedPipe: false,
  }
}

export function isSocketName(name: unknown): name is string {
  return typeof name === 'string' && SOCKET_NAME_RE.test(name)
}

export function isNamedPipePath(name: unknown): name is string {
  return typeof name === 'string' && NAMED_PIPE_RE.test(name)
}

export function isProcessAlive(pid: number): boolean {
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
