export type NoveraCommandCategory =
  | 'Overview'
  | 'Memory & Privacy'
  | 'Learning'
  | 'Skills'
  | 'Continuity'
  | 'Settings'
  | 'Portability'
  | 'Diagnostics'

export type NoveraCommandKind = 'help' | 'health' | 'panel' | 'private'

export type PrivateCommandName =
  | 'claims'
  | 'assert'
  | 'cards'
  | 'memory'
  | 'remember'
  | 'edit'
  | 'forget'
  | 'grants'
  | 'backup'
  | 'backups'
  | 'export'
  | 'restore'
  | 'handoff'
  | 'resume'
  | 'import'
  | 'relink'
  | 'reflect'
  | 'learn'
  | 'settings'
  | 'skills'
  | 'why'
  | 'stats'
  | 'report'

export type NoveraCommandName = 'help' | 'status' | 'doctor' | 'panel' | PrivateCommandName

export interface NoveraCommandSpec {
  readonly name: NoveraCommandName
  readonly category: NoveraCommandCategory
  readonly kind: NoveraCommandKind
  readonly description: string
}

const COMMAND_ROWS: ReadonlyArray<readonly [NoveraCommandName, NoveraCommandCategory, NoveraCommandKind, string]> = [
  ['help', 'Overview', 'help', 'Browse and run /novera subcommands'],
  ['status', 'Overview', 'health', 'Check Novera server and storage readiness'],
  ['why', 'Overview', 'private', 'Explain recent context selections and near misses'],
  ['stats', 'Overview', 'private', 'View retrieval latency, token estimates, and 7-day trends'],
  ['panel', 'Overview', 'panel', 'Toggle the Novera side panel or dashboard view'],
  ['memory', 'Memory & Privacy', 'private', 'Browse and inspect project or global memories'],
  ['claims', 'Memory & Privacy', 'private', 'Inspect project claims, resolve conflicts and unpin choices'],
  ['assert', 'Memory & Privacy', 'private', 'Save a structured project choice with confirmation'],
  ['remember', 'Memory & Privacy', 'private', 'Save an explicit project memory with preview and confirmation'],
  ['edit', 'Memory & Privacy', 'private', 'Edit an existing project or global memory'],
  ['forget', 'Memory & Privacy', 'private', 'Delete a memory and block re-import from older backups'],
  ['grants', 'Memory & Privacy', 'private', 'Inspect and revoke outbound model disclosure grants'],
  ['reflect', 'Learning', 'private', 'Trigger or inspect pending reflection jobs'],
  ['learn', 'Learning', 'private', 'Inspect or invalidate learned procedures'],
  ['skills', 'Skills', 'private', 'Manage learned skills, rollbacks, and manual skill companions'],
  ['handoff', 'Continuity', 'private', 'Save a worktree-scoped session handoff checkpoint'],
  ['cards', 'Continuity', 'private', 'Browse or search recent session cards in this worktree'],
  ['resume', 'Continuity', 'private', 'Resume or complete an open handoff checkpoint'],
  ['import', 'Continuity', 'private', 'Manage bounded 30-day historical session import'],
  ['relink', 'Continuity', 'private', 'Relink memories from a moved or renamed project folder'],
  ['settings', 'Settings', 'private', 'Configure inference mode, learning pause, and retention'],
  ['backup', 'Portability', 'private', 'Export a portable ZIP backup of scoped memories and evidence'],
  ['backups', 'Portability', 'private', 'List saved local ZIP backup archives'],
  ['export', 'Portability', 'private', 'Export a portable ZIP backup archive'],
  ['restore', 'Portability', 'private', 'Restore memories from a local ZIP backup archive'],
  ['doctor', 'Diagnostics', 'health', 'Run lightweight storage and local-control readiness check'],
  ['report', 'Diagnostics', 'private', 'View a sanitized aggregate diagnostic summary'],
]

export const NOVERA_COMMANDS: readonly NoveraCommandSpec[] = COMMAND_ROWS.map(
  ([name, category, kind, description]) => ({ name, category, kind, description }),
)

export const PRIVATE_COMMANDS: ReadonlySet<PrivateCommandName> = new Set(
  NOVERA_COMMANDS.filter((c): c is NoveraCommandSpec & { name: PrivateCommandName } => c.kind === 'private').map(
    (c) => c.name,
  ),
)

const KNOWN_COMMANDS: ReadonlySet<NoveraCommandName> = new Set(NOVERA_COMMANDS.map((c) => c.name))

export function isPrivateCommand(command: string): command is PrivateCommandName {
  return PRIVATE_COMMANDS.has(command as PrivateCommandName)
}

export function isKnownCommand(command: string): command is NoveraCommandName {
  return KNOWN_COMMANDS.has(command as NoveraCommandName)
}
