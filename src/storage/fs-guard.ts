import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, type Stats } from 'node:fs'
import { posix, win32 } from 'node:path'

export type SupportedPlatform = 'linux' | 'win32'

export function isSupportedDataPlatform(platform: string = process.platform): platform is SupportedPlatform {
  return platform === 'linux' || platform === 'win32'
}

export function isPosixPlatform(platform: string = process.platform): boolean {
  return platform !== 'win32'
}

export function isAbsoluteForPlatform(value: string, platform: string = process.platform): boolean {
  return platform === 'win32' ? win32.isAbsolute(value) : posix.isAbsolute(value)
}

export function joinForPlatform(platform: string, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts)
}

function cleanAbsoluteEnv(raw: string | undefined, platform: string): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return isAbsoluteForPlatform(trimmed, platform) ? trimmed : undefined
}

/**
 * Resolve the base directory for Novera local data:
 * - Linux: XDG_DATA_HOME -> HOME/.local/share (unchanged)
 * - Windows: LOCALAPPDATA -> USERPROFILE\AppData\Local (skips roaming APPDATA)
 */
export function resolveDataBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | undefined {
  if (platform === 'linux') {
    const xdgData = cleanAbsoluteEnv(env.XDG_DATA_HOME, platform)
    if (xdgData) return xdgData
    const home = cleanAbsoluteEnv(env.HOME, platform)
    if (home) return joinForPlatform(platform, home, '.local/share')
    return undefined
  }
  if (platform === 'win32') {
    const localApp = cleanAbsoluteEnv(env.LOCALAPPDATA, platform)
    if (localApp) return localApp
    const userProfile = cleanAbsoluteEnv(env.USERPROFILE, platform)
    return userProfile ? joinForPlatform(platform, userProfile, 'AppData', 'Local') : undefined
  }
  return undefined
}

export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const base = resolveDataBaseDir(env, platform)
  if (!base) throw new Error('Unsupported data directory')
  return joinForPlatform(platform, base, 'novera')
}

/**
 * Resolve the runtime directory for local control descriptors (and Unix sockets on Linux):
 * - Linux: XDG_RUNTIME_DIR/novera -> XDG_DATA_HOME/novera/run -> HOME/.local/share/novera/run
 * - Windows: <LOCALAPPDATA|USERPROFILE\AppData\Local>\novera\run
 */
export function resolveControlRuntimeDirPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | undefined {
  if (platform === 'linux') {
    const xdgRuntime = cleanAbsoluteEnv(env.XDG_RUNTIME_DIR, platform)
    if (xdgRuntime) return joinForPlatform(platform, xdgRuntime, 'novera')
    const xdgData = cleanAbsoluteEnv(env.XDG_DATA_HOME, platform)
    if (xdgData) return joinForPlatform(platform, xdgData, 'novera', 'run')
    const home = cleanAbsoluteEnv(env.HOME, platform)
    if (home) return joinForPlatform(platform, home, '.local', 'share', 'novera', 'run')
    return undefined
  }
  if (platform === 'win32') {
    const base = resolveDataBaseDir(env, platform)
    return base ? joinForPlatform(platform, base, 'novera', 'run') : undefined
  }
  return undefined
}

export type StatLike = Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile' | 'uid' | 'mode' | 'nlink'>

export type OwnerCheckOptions = {
  platform?: string
  uid?: number
  requireSingleLink?: boolean
}

/**
 * Verify that a directory is safe for owner-only state.
 * - Always rejects symlinks/reparse points and non-directories.
 * - On POSIX: requires matching UID and 0o077 mode bits cleared (no group/other access).
 * - On Windows: relies on the per-user profile ACL and skips POSIX uid/mode bit checks.
 */
export function isSafeOwnerDirStat(stat: StatLike, options: OwnerCheckOptions = {}): boolean {
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  const platform = options.platform ?? process.platform
  if (!isPosixPlatform(platform)) return true
  const uid = options.uid ?? process.getuid?.()
  return typeof uid === 'number' && stat.uid === uid && (stat.mode & 0o077) === 0
}

/**
 * Verify that a file is safe for owner-only state.
 * - Always rejects symlinks/reparse points, non-files, and hardlinks (when requireSingleLink is true).
 * - On POSIX: requires matching UID and 0o077 mode bits cleared (no group/other access).
 * - On Windows: relies on the per-user profile ACL and skips POSIX uid/mode bit checks.
 */
export function isSafeOwnerFileStat(stat: StatLike, options: OwnerCheckOptions = {}): boolean {
  if (stat.isSymbolicLink() || !stat.isFile()) return false
  if (options.requireSingleLink !== false && stat.nlink !== 1) return false
  const platform = options.platform ?? process.platform
  if (!isPosixPlatform(platform)) return true
  const uid = options.uid ?? process.getuid?.()
  return typeof uid === 'number' && stat.uid === uid && (stat.mode & 0o077) === 0
}

export function ensureOwnerDirectory(dir: string, errorMessage = 'Unsafe directory'): Stats {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!isSafeOwnerDirStat(stat)) {
    throw new Error(errorMessage)
  }
  return stat
}

/**
 * Flush directory metadata to disk on POSIX.
 * Windows does not support openSync(dir, 'r') + fsyncSync on directory handles (throws EISDIR/EPERM).
 */
export function syncDirectorySafe(dirPath: string, platform: string = process.platform): void {
  if (!isPosixPlatform(platform)) return
  const fd = openSync(dirPath, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
