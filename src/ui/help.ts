import type { Plugin } from '@opencode/plugin/tui'
import { NOVERA_COMMANDS, type NoveraCommandName } from './commands.js'

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

/** Opens an interactive searchable picker of all /novera subcommands. */
export async function runHelpCommand(ctx: TuiContext): Promise<NoveraCommandName | undefined> {
  return await ctx.ui.dialog.select<NoveraCommandName>({
    title: 'Novera commands',
    placeholder: 'Filter /novera subcommands...',
    options: NOVERA_COMMANDS.filter((c) => c.name !== 'help').map((c) => ({
      title: `/novera ${c.name}`,
      value: c.name,
      description: c.description,
      category: c.category,
    })),
  })
}
