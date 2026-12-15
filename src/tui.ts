import { Plugin } from '@opencode/plugin/tui'
import type { LocalControlClient } from './control/client.js'
import { doctor, health, novera } from './rpc.js'
import { checkLocalControlsAvailable, runPrivateCommand, type PrivateCommand } from './ui/controls.js'

const PRIVATE_COMMANDS = new Set([
  'memory',
  'remember',
  'edit',
  'forget',
  'grants',
  'backup',
  'backups',
  'export',
  'restore',
  'handoff',
  'resume',
  'import',
  'reflect',
  'learn',
  'settings',
  'skills',
  'stats',
  'report',
])

export default Plugin.define({
  id: 'novera',
  setup(ctx) {
    let pending: AbortController | undefined
    let activeClient: LocalControlClient | undefined

    function closeActiveClient() {
      activeClient?.close()
      activeClient = undefined
    }

    async function run(input?: string) {
      pending?.abort()
      closeActiveClient()

      const command = (input ?? '').trim()
      const isHealth = command === '' || command === 'status' || command === 'doctor'
      const isPrivate = PRIVATE_COMMANDS.has(command)
      if (!isHealth && !isPrivate) {
        ctx.ui.toast.show({ message: 'Usage: /novera <subcommand>' })
        return
      }

      const location = ctx.location
      const request = new AbortController()
      pending = request
      const timeoutMs = isPrivate ? 60_000 : 3000
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])

      if (isPrivate) {
        try {
          await runPrivateCommand(
            ctx,
            command as PrivateCommand,
            signal,
            (c) => { activeClient = c },
          )
        } finally {
          if (pending === request) pending = undefined
        }
        return
      }

      let message = 'Novera server unavailable'
      try {
        const client = ctx.client.rpc(novera)
        if (command === 'doctor') {
          const result = doctor.parse(await client.doctorSummary({}, { location, signal }))
          if (result.finding !== 'ok') {
            message = `Novera: ${result.finding}; locked`
          } else {
            const localOk = result.controls === 'local-only' && await checkLocalControlsAvailable(ctx, signal)
            message = `Novera: DB ready; ${localOk ? 'local-only' : 'locked'}`
          }
        } else {
          const result = health.parse(await client.status({}, { location, signal }))
          message = `Novera ${result.version}: server ${result.server}, storage ${result.storage}`
        }
      } catch {
        // Never forward transport or validation details into the terminal.
      }
      if (request.signal.aborted || JSON.stringify(location) !== JSON.stringify(ctx.location)) return
      pending = undefined
      ctx.ui.toast.show({ message })
    }

    ctx.keymap.layer(() => ({
      mode: 'global', priority: 10,
      commands: [{
        id: 'novera.status', title: 'Novera status', palette: true,
        slash: { name: 'novera', arguments: true }, run,
      }],
    }))
    return () => {
      pending?.abort()
      closeActiveClient()
    }
  },
})
