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

export function getPlatformMatrix(
  platform: string = process.platform,
  arch: string = process.arch,
): PlatformMatrix {
  const currentTarget = `${platform}-${arch}`
  const isLinuxX64 = platform === 'linux' && arch === 'x64'
  const supportLevel: PlatformSupportLevel = isLinuxX64
    ? 'verified'
    : platform === 'linux'
      ? 'unverified'
      : 'locked'

  return {
    platform,
    arch,
    currentTarget,
    supportLevel,
    localIpcSupported: platform === 'linux',
    sqliteDriver: 'bun:sqlite',
    matrix: [
      { target: 'linux-x64', support: 'verified', notes: 'CachyOS x64 + OpenCode 2.5.1 + bun:sqlite + 0700/0600 Unix IPC' },
      { target: 'linux-arm64', support: 'unverified', notes: 'Designed via POSIX/Unix IPC; host matrix verification pending' },
      { target: 'darwin-arm64', support: 'unverified', notes: 'Local IPC adapter and SQLite verification pending' },
      { target: 'darwin-x64', support: 'unverified', notes: 'Local IPC adapter and SQLite verification pending' },
      { target: 'win32-x64', support: 'locked', notes: 'Owner-only local IPC adapter not yet implemented on Windows' },
      { target: 'wsl2', support: 'locked', notes: 'Cross-boundary IPC and path checks pending validation' },
    ],
  }
}
