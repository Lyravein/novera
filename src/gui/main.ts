import type { MainContext, ServerEndpoint } from '@opencode/plugin/gui/main'
import { NoveraControlIpc } from './ipc.js'

const MAX_CONTROL_RESPONSE_BYTES = 2 * 1024 * 1024
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX16_RE = /^[0-9a-f]{16}$/
const SOCK_NAME_RE = /^n-[0-9a-f]{16}\.sock$/
const NAMED_PIPE_RE = /^\\\\\.\\pipe\\novera-[0-9a-f]{16}$/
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
    (!SOCK_NAME_RE.test(obj.socket) && !NAMED_PIPE_RE.test(obj.socket)) ||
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
): Promise<{ sockFile: string; token: string; canonicalDir: string } | { reason: string }> {
  if (!endpoint.sameMachine) return { reason: 'remote-or-non-sidecar' }
  const isWindows = process.platform === 'win32'
  if (process.platform !== 'linux' && !isWindows) return { reason: 'unsupported-platform' }
  if (!isWindows && typeof process.getuid !== 'function') return { reason: 'unsupported-platform' }
  if (!isLoopbackUrl(endpoint.url)) return { reason: 'non-loopback-url' }
  if (!directory) return { reason: 'missing-directory' }

  const uid = !isWindows ? process.getuid!() : undefined
  const infoSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)])
  let baseUrl = endpoint.url
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1)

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
    if (isWindows) {
      try {
        process.kill(info.pid, 0)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return { reason: 'pid-not-running' }
      }
    } else {
      const procStat = fs.lstatSync(`/proc/${info.pid}`)
      if (procStat.uid !== uid) return { reason: 'pid-uid-mismatch' }
    }

    const canonicalDir = fs.realpathSync(directory)
    let runtimeDir: string | undefined
    if (isWindows) {
      const localApp = process.env.LOCALAPPDATA?.trim()
      const appData = process.env.APPDATA?.trim()
      const userProfile = process.env.USERPROFILE?.trim()
      const base = localApp && path.isAbsolute(localApp)
        ? localApp
        : appData && path.isAbsolute(appData)
          ? appData
          : userProfile && path.isAbsolute(userProfile)
            ? userProfile
            : undefined
      runtimeDir = base ? path.join(base, 'novera', 'run') : undefined
    } else {
      const runtimeBase = process.env.XDG_RUNTIME_DIR?.trim()
      const dataBase = process.env.XDG_DATA_HOME?.trim()
      const homeBase = process.env.HOME?.trim() || os.homedir()
      runtimeDir = runtimeBase
        ? (path.isAbsolute(runtimeBase) ? path.join(runtimeBase, 'novera') : undefined)
        : dataBase
          ? (path.isAbsolute(dataBase) ? path.join(dataBase, 'novera', 'run') : undefined)
          : (homeBase && path.isAbsolute(homeBase) ? path.join(homeBase, '.local', 'share', 'novera', 'run') : undefined)
    }
    if (!runtimeDir) return { reason: 'runtime-dir-invalid' }

    const runtimeStat = fs.lstatSync(runtimeDir)
    if (
      runtimeStat.isSymbolicLink() ||
      !runtimeStat.isDirectory() ||
      (!isWindows && (runtimeStat.uid !== uid || (runtimeStat.mode & 0o077) !== 0))
    ) {
      return { reason: 'runtime-dir-perm-error' }
    }

    const hash = crypto.createHash('sha256').update(canonicalDir).digest('hex').slice(0, 16)
    const descFile = path.join(runtimeDir, `${info.pid}-${hash}.json`)
    const descStat = fs.lstatSync(descFile)
    if (
      descStat.isSymbolicLink() ||
      !descStat.isFile() ||
      descStat.nlink !== 1 ||
      (!isWindows && (descStat.uid !== uid || (descStat.mode & 0o077) !== 0))
    ) {
      return { reason: 'descriptor-perm-error' }
    }

    const descriptor = parseDescriptor(JSON.parse(fs.readFileSync(descFile, 'utf8')))
    if (!descriptor) return { reason: 'descriptor-invalid' }
    if (descriptor.pid !== info.pid || descriptor.hostname !== host || descriptor.directory !== canonicalDir) {
      return { reason: 'descriptor-mismatch' }
    }

    if (isWindows) {
      const expectedPipe = `\\\\.\\pipe\\novera-${descriptor.channelId}`
      if (!NAMED_PIPE_RE.test(descriptor.socket) || descriptor.socket !== expectedPipe) {
        return { reason: 'socket-perm-error' }
      }
      return { sockFile: descriptor.socket, token: descriptor.token, canonicalDir }
    }

    if (!SOCK_NAME_RE.test(descriptor.socket)) return { reason: 'socket-perm-error' }
    const sockFile = path.join(runtimeDir, descriptor.socket)
    const sockStat = fs.lstatSync(sockFile)
    if (sockStat.isSymbolicLink() || !sockStat.isSocket() || sockStat.uid !== uid || (sockStat.mode & 0o077) !== 0) {
      return { reason: 'socket-perm-error' }
    }

    return { sockFile, token: descriptor.token, canonicalDir }
  } catch {
    return { reason: 'descriptor-unavailable' }
  }
}

/** Creates the fail-closed main-process IPC bridge handlers for Novera local controls. */
export function createMainBridgeHandlers(getEndpoint: EndpointLookup) {
  type RequestResult = { ok: boolean; code: string; dataJson: string }
  type PooledConn = {
    sockFile: string
    token: string
    socket: import('node:net').Socket
    inflight: Map<string, (res: RequestResult) => void>
    close: () => void
  }

  const pool = new Map<string, PooledConn>()
  const pendingConnects = new Map<string, { sockFile: string; token: string; promise: Promise<PooledConn | undefined> }>()

  async function openConnection(key: string, sockFile: string, token: string): Promise<PooledConn | undefined> {
    const net = await import('node:net')
    const { StringDecoder } = await import('node:string_decoder')

    return await new Promise<PooledConn | undefined>((resolve) => {
      const socket = net.createConnection(sockFile)
      const decoder = new StringDecoder('utf8')
      const inflight = new Map<string, (res: RequestResult) => void>()
      let buffer = ''
      let connected = false

      const conn: PooledConn = {
        sockFile,
        token,
        socket,
        inflight,
        close: () => {
          if (pool.get(key) === conn) pool.delete(key)
          for (const [id, finish] of inflight) {
            inflight.delete(id)
            finish({ ok: false, code: 'unavailable', dataJson: 'null' })
          }
          socket.destroy()
        },
      }

      const timer = setTimeout(() => {
        if (!connected) {
          socket.destroy()
          resolve(undefined)
        }
      }, 2000)

      socket.once('connect', () => {
        connected = true
        clearTimeout(timer)
        socket.unref()
        resolve(conn)
      })

      socket.on('data', (chunk) => {
        buffer += decoder.write(chunk)
        let nl = buffer.indexOf('\n')
        while (nl !== -1) {
          const rawLine = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (Buffer.byteLength(rawLine, 'utf8') > MAX_CONTROL_RESPONSE_BYTES) {
            conn.close()
            return
          }
          const line = rawLine.trim()
          if (!line) {
            nl = buffer.indexOf('\n')
            continue
          }
          try {
            const parsed = parseResponse(JSON.parse(line))
            if (!parsed) {
              conn.close()
              return
            }
            const finish = inflight.get(parsed.id)
            if (finish) {
              inflight.delete(parsed.id)
              if (inflight.size === 0 && !socket.destroyed) socket.unref()
              if (parsed.ok) {
                finish({ ok: true, code: 'ok', dataJson: JSON.stringify(parsed.data ?? null) })
              } else {
                finish({ ok: false, code: parsed.code, dataJson: 'null' })
              }
            }
          } catch {
            conn.close()
            return
          }
          nl = buffer.indexOf('\n')
        }
        if (Buffer.byteLength(buffer, 'utf8') > MAX_CONTROL_RESPONSE_BYTES) {
          conn.close()
        }
      })

      socket.once('error', () => {
        clearTimeout(timer)
        conn.close()
        if (!connected) resolve(undefined)
      })

      socket.once('close', () => {
        clearTimeout(timer)
        conn.close()
        if (!connected) resolve(undefined)
      })
    })
  }

  async function getConnection(
    serverId: string,
    canonicalDir: string,
    sockFile: string,
    token: string,
  ): Promise<PooledConn | undefined> {
    const key = `${serverId}\0${canonicalDir}`
    const existing = pool.get(key)
    if (existing) {
      if (existing.sockFile === sockFile && existing.token === token && !existing.socket.destroyed) {
        return existing
      }
      existing.close()
    }

    const pending = pendingConnects.get(key)
    if (pending && pending.sockFile === sockFile && pending.token === token) {
      return await pending.promise
    }

    const promise = openConnection(key, sockFile, token).then((conn) => {
      const currentPending = pendingConnects.get(key)
      if (currentPending?.promise === promise) pendingConnects.delete(key)
      if (!conn) return undefined
      const prior = pool.get(key)
      if (prior && prior !== conn) prior.close()
      pool.set(key, conn)
      return conn
    })
    pendingConnects.set(key, { sockFile, token, promise })
    return await promise
  }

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

      const reqSignal = AbortSignal.any([caller.signal, AbortSignal.timeout(15_000)])
      if (reqSignal.aborted) return { ok: false, code: 'unavailable', dataJson: 'null' }

      const conn = await getConnection(input.serverId, resolved.canonicalDir, resolved.sockFile, resolved.token)
      if (!conn || conn.socket.destroyed || reqSignal.aborted) {
        return { ok: false, code: 'unavailable', dataJson: 'null' }
      }

      return await new Promise<RequestResult>((resolve) => {
        const id = crypto.randomUUID()
        let settled = false

        const finish = (result: RequestResult) => {
          if (settled) return
          settled = true
          reqSignal.removeEventListener('abort', onAbort)
          conn.inflight.delete(id)
          if (conn.inflight.size === 0 && !conn.socket.destroyed) conn.socket.unref()
          resolve(result)
        }

        const onAbort = () => finish({ ok: false, code: 'unavailable', dataJson: 'null' })
        reqSignal.addEventListener('abort', onAbort, { once: true })
        conn.socket.ref()
        conn.inflight.set(id, finish)
        conn.socket.write(JSON.stringify({ id, token: resolved.token, op: input.op, payload }) + '\n')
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
