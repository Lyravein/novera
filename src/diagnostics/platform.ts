export type PlatformSupportLevel = 'verified' | 'unverified' | 'locked'

export type PlatformSupportEntry = {
  target: string
  support: PlatformSupportLevel
  notes: string
}

export type PlatformMatrix = {
  platform: string
  arch: string
  currentTarget: string
  supportLevel: PlatformSupportLevel
  localIpcSupported: boolean
  sqliteDriver: 'bun:sqlite'
  matrix: PlatformSupportEntry[]
}

export type DoctorControlsReason =
  | 'ok'
  | 'storage-unavailable'
  | 'no-project-directory'
  | 'scope-unavailable'
  | 'unsupported-platform'
  | 'ipc-start-failed'

export type DoctorSummaryInput = {
  finding: string
  controls: 'locked' | 'local-only'
  platform?: string
  supportLevel?: PlatformSupportLevel
  controlsReason?: DoctorControlsReason
  eventStream?: 'active' | 'dead' | 'unavailable'
  lastDegradedCode?: string
  abnormalExit?: boolean
  walPending?: boolean
  outdatedArtifactsCount?: number
}

export function getPlatformMatrix(
  platform: string = typeof process !== 'undefined' ? process.platform : 'unknown',
  arch: string = typeof process !== 'undefined' ? process.arch : 'unknown',
): PlatformMatrix {
  const currentTarget = `${platform}-${arch}`
  const isLinuxX64 = platform === 'linux' && arch === 'x64'
  const supportLevel: PlatformSupportLevel = isLinuxX64
    ? 'verified'
    : platform === 'linux' || platform === 'win32'
      ? 'unverified'
      : 'locked'

  return {
    platform,
    arch,
    currentTarget,
    supportLevel,
    localIpcSupported: platform === 'linux' || platform === 'win32',
    sqliteDriver: 'bun:sqlite',
    matrix: [
      { target: 'linux-x64', support: 'verified', notes: 'CachyOS x64 + OpenCode 2.5.1 + bun:sqlite + 0700/0600 Unix IPC' },
      { target: 'linux-arm64', support: 'unverified', notes: 'Designed via POSIX/Unix IPC; host matrix verification pending' },
      { target: 'darwin-arm64', support: 'locked', notes: 'Deferred until 0.2 cross-platform validation' },
      { target: 'darwin-x64', support: 'locked', notes: 'Deferred until 0.2 cross-platform validation' },
      { target: 'win32-x64', support: 'unverified', notes: 'Windows LOCALAPPDATA storage and named-pipe token IPC implemented; host verification pending' },
      { target: 'wsl2', support: 'locked', notes: 'Cross-boundary IPC and path checks pending validation' },
    ],
  }
}

/**
 * Format a concise, privacy-safe doctor status line that remains useful even when
 * local control IPC is unavailable or locked. Never includes filesystem paths.
 */
export function formatDoctorSummary(
  result: DoctorSummaryInput,
  options: { localClientAvailable?: boolean; clientReason?: string } = {},
): string {
  const fallbackPlatform = getPlatformMatrix()
  const target = result.platform ?? fallbackPlatform.currentTarget
  const support = result.supportLevel ?? fallbackPlatform.supportLevel
  const tag = `[${target}, ${support}]`

  let base: string
  if (result.finding !== 'ok') {
    const reason = result.controlsReason && result.controlsReason !== 'ok'
      ? result.controlsReason
      : 'storage-unavailable'
    base = `Novera: ${result.finding}; locked (${reason}) ${tag}`
  } else if (result.controls === 'local-only' && options.localClientAvailable !== false) {
    base = `Novera: DB ready; local-only ${tag}`
  } else {
    const reason = result.controls !== 'local-only'
      ? (result.controlsReason && result.controlsReason !== 'ok' ? result.controlsReason : 'server-ipc-locked')
      : (options.clientReason ?? 'client-ipc-unavailable')
    base = `Novera: DB ready; locked (${reason}) ${tag}`
  }

  const extras: string[] = []
  if (result.eventStream === 'dead') extras.push('; event stream dead')
  if (result.abnormalExit === true) extras.push('; prior abnormal exit')
  if (result.walPending === true) extras.push('; WAL cleanup pending')
  if (result.outdatedArtifactsCount && result.outdatedArtifactsCount > 0) {
    extras.push(`; outdated artifacts (${result.outdatedArtifactsCount})`)
  }
  if (result.lastDegradedCode) extras.push(`; last error: ${result.lastDegradedCode}`)
  return base + extras.join('')
}
