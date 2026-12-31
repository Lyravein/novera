import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { hostname, userInfo } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import type { ApprovalService, TrustedViewer } from '../privacy/approvals.js'
import { logDiagnostic } from '../diagnostics/logger.js'
import { isSafeOwnerDirStat } from '../storage/fs-guard.js'
import { controlEndpoint, controlRuntimeDir, descriptorPath, pruneStaleDescriptors } from './paths.js'
import { ControlRequest, MAX_CONTROL_LINE_BYTES, type ControlResponse } from './protocol.js'

export async function startLocalControlServer(deps: {
  approvals: ApprovalService
  projectScope: string
  directory: string
  bootstrap?: {
    runBatch(opts?: { maxSessions?: number; respectLoad?: boolean }): Promise<unknown>
  }
  reflection?: {
    processPending(opts?: { maxJobs?: number; respectLoad?: boolean }): Promise<unknown>
  }
  onSkillsChanged?: () => Promise<void>
  refreshManualSkills?: () => Promise<unknown>
}): Promise<{ close(): Promise<void> }> {
  const runtimeDir = controlRuntimeDir()
  pruneStaleDescriptors(runtimeDir)

  const channelId = randomBytes(8).toString('hex')
  const token = randomBytes(32).toString('hex')
  const tokenBuf = Buffer.from(token, 'utf8')
  const { endpoint, descriptorSocket, isNamedPipe } = controlEndpoint(runtimeDir, channelId)
  const descFile = descriptorPath(runtimeDir, process.pid, deps.directory)
  let viewerId = `local-uid-${process.getuid?.() ?? 'unknown'}`
  if (process.platform === 'win32') {
    try {
      viewerId = `local-win32-${userInfo().username || 'user'}`
    } catch {
      viewerId = 'local-win32-user'
    }
  }
  const sockets = new Set<Socket>()

  if (!isNamedPipe) {
    rmSync(endpoint, { force: true })
  }

  function send(socket: Socket, response: ControlResponse): void {
    if (socket.destroyed) return
    socket.write(JSON.stringify(response) + '\n')
  }

  function handleRequest(socket: Socket, viewer: TrustedViewer, line: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      socket.destroy()
      return
    }
    const parsed = ControlRequest.safeParse(raw)
    if (!parsed.success) {
      const maybeId = typeof (raw as { id?: unknown })?.id === 'string'
        ? (raw as { id: string }).id.slice(0, 64)
        : 'unknown'
      send(socket, { id: maybeId, ok: false, code: 'invalid' })
      return
    }
    const req = parsed.data
    const supplied = Buffer.from(req.token, 'utf8')
    if (supplied.length !== tokenBuf.length || !timingSafeEqual(supplied, tokenBuf)) {
      send(socket, { id: req.id, ok: false, code: 'unavailable' })
      socket.destroy()
      return
    }

    if (req.op === 'read.list') {
      const res = deps.approvals.readList(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.search') {
      const res = deps.approvals.readSearch(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.grants') {
      const res = deps.approvals.readGrants(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.backups') {
      const res = deps.approvals.readBackups(viewer, deps.projectScope)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.claims' || req.op === 'read.session_cards') {
      const res = req.op === 'read.claims'
        ? deps.approvals.readClaims(viewer, deps.projectScope, req.payload)
        : deps.approvals.readSessionCards(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.checkpoints') {
      const res = deps.approvals.readCheckpoints(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.bootstrap') {
      const res = deps.approvals.readBootstrap(viewer, deps.projectScope)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'bootstrap.step') {
      if (!deps.approvals.isAuthorized(viewer) || !deps.bootstrap) {
        send(socket, { id: req.id, ok: false, code: 'unavailable' })
        return
      }
      deps.bootstrap
        .runBatch({ maxSessions: req.payload.maxSessions, respectLoad: false })
        .then((data) => send(socket, { id: req.id, ok: true, data }))
        .catch(() => send(socket, { id: req.id, ok: false, code: 'unavailable' }))
      return
    }
    if (req.op === 'read.learning') {
      const res = deps.approvals.readLearning(viewer, deps.projectScope)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'learning.reflect') {
      if (!deps.approvals.isAuthorized(viewer) || !deps.reflection) {
        send(socket, { id: req.id, ok: false, code: 'unavailable' })
        return
      }
      deps.reflection
        .processPending({ maxJobs: req.payload.maxJobs, respectLoad: false })
        .then((data) => send(socket, { id: req.id, ok: true, data }))
        .catch(() => send(socket, { id: req.id, ok: false, code: 'unavailable' }))
      return
    }
    if (req.op === 'read.skills') {
      const sendReadSkills = () => {
        const res = deps.approvals.readSkills(viewer, deps.projectScope, req.payload)
        send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      }
      if (deps.refreshManualSkills) {
        deps.refreshManualSkills()
          .catch((err) => logDiagnostic('skills', 'refresh_failed', err))
          .finally(sendReadSkills)
      } else {
        sendReadSkills()
      }
      return
    }
    if (req.op === 'read.admission') {
      const res = deps.approvals.readAdmission(viewer, deps.projectScope, req.payload)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.stats') {
      const res = deps.approvals.readStats(viewer, deps.projectScope)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'read.projects') {
      const res = deps.approvals.readProjects(viewer, deps.projectScope)
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    if (req.op === 'preview') {
      const sendPreview = () => {
        const res = deps.approvals.preview(viewer, deps.projectScope, req.payload)
        send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      }
      if (req.payload.type.startsWith('skill.') && deps.refreshManualSkills) {
        deps.refreshManualSkills()
          .catch((err) => logDiagnostic('skills', 'refresh_failed', err))
          .finally(sendPreview)
      } else {
        sendPreview()
      }
      return
    }
    if (req.op === 'commit') {
      const res = deps.approvals.commit(viewer, deps.projectScope, req.payload)
      if (res.ok && res.data.reloadSkills && deps.onSkillsChanged) {
        deps.onSkillsChanged()
          .catch((err) => logDiagnostic('skills', 'reload_failed', err))
          .finally(() => send(socket, { id: req.id, ok: true, data: res.data }))
        return
      }
      send(socket, res.ok ? { id: req.id, ok: true, data: res.data } : { id: req.id, ok: false, code: res.code })
      return
    }
    const cancelled = deps.approvals.cancel(viewer, req.payload.planId)
    send(socket, { id: req.id, ok: true, data: { cancelled } })
  }

  const server = createServer((socket) => {
    sockets.add(socket)
    const connChannelId = randomUUID()
    const viewer: TrustedViewer = { viewerId, channelId: connChannelId, transport: 'local-owner-ipc' }
    deps.approvals.registerChannel(connChannelId)

    let buffer = ''
    const decoder = new StringDecoder('utf8')
    const cleanupSocket = () => {
      sockets.delete(socket)
      deps.approvals.revokeChannel(connChannelId)
    }

    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk)
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const rawLine = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (Buffer.byteLength(rawLine, 'utf8') > MAX_CONTROL_LINE_BYTES) {
          socket.destroy()
          return
        }
        const line = rawLine.trim()
        if (line) {
          handleRequest(socket, viewer, line)
          if (socket.destroyed) return
        }
        newline = buffer.indexOf('\n')
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_CONTROL_LINE_BYTES) {
        socket.destroy()
      }
    })
    socket.on('close', cleanupSocket)
    socket.on('error', cleanupSocket)
  })

  const runtimeStat = lstatSync(runtimeDir)
  if (!isSafeOwnerDirStat(runtimeStat)) {
    throw new Error('Unsafe control runtime directory')
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    const onListen = () => {
      server.removeListener('error', reject)
      try {
        if (!isNamedPipe) {
          chmodSync(endpoint, 0o600)
        }
        const payload = JSON.stringify({
          protocol: 1,
          pid: process.pid,
          hostname: hostname(),
          channelId,
          socket: descriptorSocket,
          directory: deps.directory,
          token,
        })
        const tmp = `${descFile}.${channelId}.tmp`
        const fd = openSync(tmp, 'wx', 0o600)
        try {
          writeFileSync(fd, payload, 'utf8')
        } finally {
          closeSync(fd)
        }
        renameSync(tmp, descFile)
        resolve()
      } catch (error) {
        if (!isNamedPipe) rmSync(endpoint, { force: true })
        reject(error)
      }
    }
    if (isNamedPipe) {
      server.listen({ path: endpoint, readableAll: false, writableAll: false }, onListen)
    } else {
      server.listen(endpoint, onListen)
    }
  }).catch((error) => {
    for (const sock of sockets) sock.destroy()
    server.close()
    if (!isNamedPipe) rmSync(endpoint, { force: true })
    throw error
  })

  return {
    async close() {
      deps.approvals.dispose()
      for (const sock of sockets) sock.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (!isNamedPipe) rmSync(endpoint, { force: true })
      try {
        const current = JSON.parse(readFileSync(descFile, 'utf8')) as { channelId?: string }
        if (current.channelId === channelId) {
          rmSync(descFile, { force: true })
        }
      } catch {
        // Ignore missing or already replaced descriptor.
      }
    },
  }
}
