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
  | 'reflect'
  | 'learn'
  | 'settings'
  | 'skills'
  | 'stats'
  | 'report'

export type NoveraCommandName = 'help' | 'status' | 'doctor' | 'panel' | PrivateCommandName

export interface NoveraCommandSpec {
  readonly name: NoveraCommandName
  readonly category: NoveraCommandCategory
  readonly kind: NoveraCommandKind
  readonly description: string
}

export const NOVERA_COMMANDS: readonly NoveraCommandSpec[] = [
  {
    name: 'help',
    category: 'Overview',
    kind: 'help',
    description: 'Browse and run /novera subcommands',
  },
  {
    name: 'status',
    category: 'Overview',
    kind: 'health',
    description: 'Check Novera server and storage readiness',
  },
  {
    name: 'stats',
    category: 'Overview',
    kind: 'private',
    description: 'View retrieval latency, token estimates, and 7-day trends',
  },
  {
    name: 'panel',
    category: 'Overview',
    kind: 'panel',
    description: 'Toggle the Novera side panel or dashboard view',
  },
  {
    name: 'memory',
    category: 'Memory & Privacy',
    kind: 'private',
    description: 'Browse and inspect project or global memories',
  },
  {
    name: 'remember',
    category: 'Memory & Privacy',
    kind: 'private',
    description: 'Save an explicit project memory with preview and confirmation',
  },
  {
    name: 'edit',
    category: 'Memory & Privacy',
    kind: 'private',
    description: 'Edit an existing project or global memory',
  },
  {
    name: 'forget',
    category: 'Memory & Privacy',
    kind: 'private',
    description: 'Delete a memory and block re-import from older backups',
  },
  {
    name: 'grants',
    category: 'Memory & Privacy',
    kind: 'private',
    description: 'Inspect and revoke outbound model disclosure grants',
  },
  {
    name: 'reflect',
    category: 'Learning',
    kind: 'private',
    description: 'Trigger or inspect pending reflection jobs',
  },
  {
    name: 'learn',
    category: 'Learning',
    kind: 'private',
    description: 'Inspect or invalidate learned procedures',
  },
  {
    name: 'skills',
    category: 'Skills',
    kind: 'private',
    description: 'Manage learned skills, rollbacks, and manual skill companions',
  },
  {
    name: 'handoff',
    category: 'Continuity',
    kind: 'private',
    description: 'Save a worktree-scoped session handoff checkpoint',
  },
  {
    name: 'resume',
    category: 'Continuity',
    kind: 'private',
    description: 'Resume or complete an open handoff checkpoint',
  },
  {
    name: 'import',
    category: 'Continuity',
    kind: 'private',
    description: 'Manage bounded 30-day historical session import',
  },
  {
    name: 'settings',
    category: 'Settings',
    kind: 'private',
    description: 'Configure inference mode, learning pause, and retention',
  },
  {
    name: 'backup',
    category: 'Portability',
    kind: 'private',
    description: 'Export a portable ZIP backup of scoped memories and evidence',
  },
  {
    name: 'backups',
    category: 'Portability',
    kind: 'private',
    description: 'List saved local ZIP backup archives',
  },
  {
    name: 'export',
    category: 'Portability',
    kind: 'private',
    description: 'Export a portable ZIP backup archive',
  },
  {
    name: 'restore',
    category: 'Portability',
    kind: 'private',
    description: 'Restore memories from a local ZIP backup archive',
  },
  {
    name: 'doctor',
    category: 'Diagnostics',
    kind: 'health',
    description: 'Run lightweight storage and local-control readiness check',
  },
  {
    name: 'report',
    category: 'Diagnostics',
    kind: 'private',
    description: 'View a sanitized aggregate diagnostic summary',
  },
] as const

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
