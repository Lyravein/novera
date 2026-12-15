import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createConnection } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { controlRuntimeDir, descriptorPath } from './paths.js'
import { ControlDescriptor, ControlResponse, MAX_CONTROL_RESPONSE_BYTES, type ControlRequest } from './protocol.js'

export type ServerIdentityInfo = {
  pid?: number
  hostname?: string
  urls?: readonly string[]
}

export type LocalControlClient = {
  request<T = unknown>(op: ControlRequest['op'], payload: unknown, signal?: AbortSignal): Promise<
    { ok: true; data: T } | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' | 'stale' }
  >
  close(): void
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function hasRemoteServerArg(argv: readonly string[] = process.argv): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--server' && i + 1 < argv.length) {
      if (!isLoopbackUrl(argv[i + 1])) return true
    } else if (arg.startsWith('--server=')) {
      if (!isLoopbackUrl(arg.slice('--server='.length))) return true
    }
  }
  return false
}

export async function connectLocalControl(options: {
  directory?: string
  serverInfo?: ServerIdentityInfo
  argv?: readonly string[]
  timeoutMs?: number
}): Promise<LocalControlClient | undefined> {
  try {
    if (process.platform !== 'linux' || typeof process.getuid !== 'function') return undefined
    if (hasRemoteServerArg(options.argv)) return undefined
    const uid = process.getuid()
    const info = options.serverInfo
    if (
      !info ||
      typeof info.pid !== 'number' ||
      !Number.isInteger(info.pid) ||
      info.pid <= 0 ||
      info.hostname !== hostname() ||
      !Array.isArray(info.urls) ||
      info.urls.length === 0 ||
      !info.urls.every(isLoopbackUrl)
    ) {
      return undefined
    }

    const procStat = lstatSync(`/proc/${info.pid}`)
    if (procStat.uid !== uid) return undefined
    if (!options.directory) return undefined

    const canonicalDir = realpathSync(options.directory)
    const runtimeDir = controlRuntimeDir()
    const descFile = descriptorPath(runtimeDir, info.pid, canonicalDir)
    const descStat = lstatSync(descFile)
    if (
      descStat.isSymbolicLink() ||
      !descStat.isFile() ||
      descStat.uid !== uid ||
      descStat.nlink !== 1 ||
      (descStat.mode & 0o077) !== 0
    ) {
      return undefined
    }

    const parsed = ControlDescriptor.safeParse(JSON.parse(readFileSync(descFile, 'utf8')))
    if (!parsed.success) return undefined
    const descriptor = parsed.data
    if (descriptor.pid !== info.pid || descriptor.hostname !== hostname() || descriptor.directory !== canonicalDir) {
      return undefined
    }

    const sockFile = join(runtimeDir, descriptor.socket)
    const sockStat = lstatSync(sockFile)
    if (sockStat.isSymbolicLink() || !sockStat.isSocket() || sockStat.uid !== uid || (sockStat.mode & 0o077) !== 0) {
      return undefined
    }

    const timeoutMs = options.timeoutMs ?? 2000
    const socket = await new Promise<ReturnType<typeof createConnection>>((resolve, reject) => {
      const conn = createConnection(sockFile)
      const timer = setTimeout(() => {
        conn.destroy()
        reject(new Error('timeout'))
      }, timeoutMs)
      conn.once('connect', () => {
        clearTimeout(timer)
        resolve(conn)
      })
      conn.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    const inflight = new Map<string, (response: ControlResponse) => void>()
    const decoder = new StringDecoder('utf8')
    let buffer = ''

    const failAll = () => {
      for (const [id, finish] of inflight) {
        inflight.delete(id)
        finish({ id, ok: false, code: 'unavailable' })
      }
    }

    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk)
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const rawLine = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (Buffer.byteLength(rawLine, 'utf8') > MAX_CONTROL_RESPONSE_BYTES) {
          socket.destroy()
          return
        }
        const line = rawLine.trim()
        if (line) {
          try {
            const parsedRes = ControlResponse.safeParse(JSON.parse(line))
            if (!parsedRes.success) {
              socket.destroy()
              return
            }
            const resolver = inflight.get(parsedRes.data.id)
            if (resolver) {
              inflight.delete(parsedRes.data.id)
              resolver(parsedRes.data)
            }
          } catch {
            socket.destroy()
            return
          }
        }
        newline = buffer.indexOf('\n')
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_CONTROL_RESPONSE_BYTES) {
        socket.destroy()
      }
    })
    socket.on('close', failAll)
    socket.on('error', failAll)

    return {
      async request<T = unknown>(op: ControlRequest['op'], payload: unknown, signal?: AbortSignal) {
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000)
        if (socket.destroyed || reqSignal.aborted) {
          return { ok: false as const, code: 'unavailable' as const }
        }
        const id = randomUUID()
        return await new Promise<
          { ok: true; data: T } | { ok: false; code: 'unavailable' | 'invalid' | 'rejected' | 'stale' }
        >((resolve) => {
          const onAbort = () => {
            inflight.delete(id)
            resolve({ ok: false, code: 'unavailable' })
          }
          reqSignal.addEventListener('abort', onAbort, { once: true })
          inflight.set(id, (res) => {
            reqSignal.removeEventListener('abort', onAbort)
            if (res.ok) resolve({ ok: true, data: res.data as T })
            else resolve({ ok: false, code: res.code })
          })
          socket.write(JSON.stringify({ id, token: descriptor.token, op, payload }) + '\n')
        })
      },
      close() {
        failAll()
        socket.destroy()
      },
    }
  } catch {
    return undefined
  }
}
