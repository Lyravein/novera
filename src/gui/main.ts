import type { MainContext, ServerEndpoint } from '@opencode/plugin/gui/main'
import { NoveraControlIpc } from './ipc.js'

const MAX_CONTROL_LINE_BYTES = 65_536
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX16_RE = /^[0-9a-f]{16}$/
const SOCK_NAME_RE = /^n-[0-9a-f]{16}\.sock$/
const VALID_ERROR_CODES = new Set(['unavailable', 'invalid', 'rejected', 'stale'])

type ParsedDescriptor = {
  protocol: 1
  pid: number
  hostname: string
  channelId: string
  socket: string
  directory: string
  token: string
}

export type EndpointLookup = (serverId: string) => Pick<ServerEndpoint, 'id' | 'url' | 'headers' | 'sameMachine'> | undefined

function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function parseDescriptor(raw: unknown): ParsedDescriptor | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  if (
    obj.protocol !== 1 ||
    typeof obj.pid !== 'number' ||
    !Number.isInteger(obj.pid) ||
    obj.pid <= 0 ||
    typeof obj.hostname !== 'string' ||
    obj.hostname.length < 1 ||
    obj.hostname.length > 255 ||
    typeof obj.channelId !== 'string' ||
    !HEX16_RE.test(obj.channelId) ||
    typeof obj.socket !== 'string' ||
    !SOCK_NAME_RE.test(obj.socket) ||
    typeof obj.directory !== 'string' ||
    obj.directory.length < 1 ||
    typeof obj.token !== 'string' ||
    !HEX64_RE.test(obj.token)
  ) {
    return undefined
  }
  return {
    protocol: 1,
    pid: obj.pid,
    hostname: obj.hostname,
    channelId: obj.channelId,
    socket: obj.socket,
    directory: obj.directory,
    token: obj.token,
  }
}

function parseResponse(raw: unknown): { id: string; ok: true; data: unknown } | { id: string; ok: false; code: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || obj.id.length < 1 || obj.id.length > 64) return undefined
  if (obj.ok === true) return { id: obj.id, ok: true, data: obj.data }
  if (obj.ok === false && typeof obj.code === 'string' && VALID_ERROR_CODES.has(obj.code)) {
    return { id: obj.id, ok: false, code: obj.code }
  }
  return undefined
}

async function resolveVerifiedSocket(
  endpoint: Pick<ServerEndpoint, 'url' | 'headers' | 'sameMachine'>,
  directory: string,
  signal: AbortSignal,
): Promise<{ sockFile: string; token: string } | { reason: string }> {
  if (!endpoint.sameMachine) return { reason: 'remote-or-non-sidecar' }
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return { reason: 'unsupported-platform' }
  if (!isLoopbackUrl(endpoint.url)) return { reason: 'non-loopback-url' }
  if (!directory) return { reason: 'missing-directory' }

  const uid = process.getuid()
  const infoSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)])
  const baseUrl = endpoint.url.replace(/\/+$/, '')

  let info: { pid?: unknown; hostname?: unknown; urls?: unknown }
  try {
    const res = await fetch(`${baseUrl}/api/info`, {
      headers: endpoint.headers,
      signal: infoSignal,
    })
    if (!res.ok) return { reason: 'info-http-error' }
    info = (await res.json()) as { pid?: unknown; hostname?: unknown; urls?: unknown }
  } catch {
    return { reason: 'info-unreachable' }
  }

  const crypto = await import('node:crypto')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')

  const host = os.hostname()
  if (typeof info.pid !== 'number' || !Number.isInteger(info.pid) || info.pid <= 0) return { reason: 'invalid-pid' }
  if (info.hostname !== host) return { reason: 'hostname-mismatch' }
  if (info.urls !== undefined && (!Array.isArray(info.urls) || info.urls.length === 0 || !info.urls.every((u) => typeof u === 'string' && isLoopbackUrl(u)))) {
    return { reason: 'non-loopback-urls' }
  }

  try {
    const procStat = fs.lstatSync(`/proc/${info.pid}`)
    if (procStat.uid !== uid) return { reason: 'pid-uid-mismatch' }

    const canonicalDir = fs.realpathSync(directory)
    const runtimeBase = process.env.XDG_RUNTIME_DIR?.trim()
    const dataBase = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share')
    const runtimeDir = runtimeBase ? path.join(runtimeBase, 'novera') : path.join(dataBase, 'novera', 'run')

    const hash = crypto.createHash('sha256').update(canonicalDir).digest('hex').slice(0, 16)
    const descFile = path.join(runtimeDir, `${info.pid}-${hash}.json`)
    const descStat = fs.lstatSync(descFile)
    if (descStat.isSymbolicLink() || !descStat.isFile() || descStat.uid !== uid || descStat.nlink !== 1 || (descStat.mode & 0o077) !== 0) {
      return { reason: 'descriptor-perm-error' }
    }

    const descriptor = parseDescriptor(JSON.parse(fs.readFileSync(descFile, 'utf8')))
    if (!descriptor) return { reason: 'descriptor-invalid' }
    if (descriptor.pid !== info.pid || descriptor.hostname !== host || descriptor.directory !== canonicalDir) {
      return { reason: 'descriptor-mismatch' }
    }

    const sockFile = path.join(runtimeDir, descriptor.socket)
    const sockStat = fs.lstatSync(sockFile)
    if (sockStat.isSymbolicLink() || !sockStat.isSocket() || sockStat.uid !== uid || (sockStat.mode & 0o077) !== 0) {
      return { reason: 'socket-perm-error' }
    }

    return { sockFile, token: descriptor.token }
  } catch {
    return { reason: 'descriptor-unavailable' }
  }
}

/** Creates the fail-closed main-process IPC bridge handlers for Novera local controls. */
export function createMainBridgeHandlers(getEndpoint: EndpointLookup) {
  return {
    async probe(input: { serverId: string; directory: string }, caller: { signal: AbortSignal }) {
      const endpoint = getEndpoint(input.serverId)
      if (!endpoint) return { available: false, reason: 'endpoint-unknown' }
      const resolved = await resolveVerifiedSocket(endpoint, input.directory, caller.signal)
      if ('reason' in resolved) return { available: false, reason: resolved.reason }
      return { available: true, reason: 'local-only' }
    },

    async request(
      input: { serverId: string; directory: string; op: string; payloadJson: string },
      caller: { signal: AbortSignal },
    ) {
      const endpoint = getEndpoint(input.serverId)
      if (!endpoint) return { ok: false, code: 'unavailable', dataJson: 'null' }

      let payload: unknown
      try {
        payload = JSON.parse(input.payloadJson)
      } catch {
        return { ok: false, code: 'invalid', dataJson: 'null' }
      }

      const resolved = await resolveVerifiedSocket(endpoint, input.directory, caller.signal)
      if ('reason' in resolved) return { ok: false, code: 'unavailable', dataJson: 'null' }

      const crypto = await import('node:crypto')
      const net = await import('node:net')

      const reqSignal = AbortSignal.any([caller.signal, AbortSignal.timeout(15_000)])
      if (reqSignal.aborted) return { ok: false, code: 'unavailable', dataJson: 'null' }

      return await new Promise<{ ok: boolean; code: string; dataJson: string }>((resolve) => {
        const socket = net.createConnection(resolved.sockFile)
        const id = crypto.randomUUID()
        let buffer = ''
        let settled = false

        const finish = (result: { ok: boolean; code: string; dataJson: string }) => {
          if (settled) return
          settled = true
          reqSignal.removeEventListener('abort', onAbort)
          socket.destroy()
          resolve(result)
        }

        const onAbort = () => finish({ ok: false, code: 'unavailable', dataJson: 'null' })
        reqSignal.addEventListener('abort', onAbort, { once: true })

        socket.once('connect', () => {
          socket.write(JSON.stringify({ id, token: resolved.token, op: input.op, payload }) + '\n')
        })

        socket.on('data', (chunk) => {
          buffer += chunk.toString('utf8')
          if (Buffer.byteLength(buffer) > MAX_CONTROL_LINE_BYTES) {
            finish({ ok: false, code: 'unavailable', dataJson: 'null' })
            return
          }
          const nl = buffer.indexOf('\n')
          if (nl === -1) return
          const line = buffer.slice(0, nl).trim()
          if (!line) return
          try {
            const parsed = parseResponse(JSON.parse(line))
            if (!parsed || parsed.id !== id) return
            if (parsed.ok) {
              finish({ ok: true, code: 'ok', dataJson: JSON.stringify(parsed.data ?? null) })
            } else {
              finish({ ok: false, code: parsed.code, dataJson: 'null' })
            }
          } catch {
            finish({ ok: false, code: 'unavailable', dataJson: 'null' })
          }
        })

        socket.once('error', () => finish({ ok: false, code: 'unavailable', dataJson: 'null' }))
        socket.once('close', () => finish({ ok: false, code: 'unavailable', dataJson: 'null' }))
      })
    },
  }
}

export function setupNoveraMain(ctx: MainContext): void {
  ctx.provide(
    NoveraControlIpc,
    createMainBridgeHandlers((serverId) => ctx.serverEndpoints.get(serverId)),
  )
}
