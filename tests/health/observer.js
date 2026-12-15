import { Plugin } from '@opencode/plugin'
import { appendFileSync } from 'node:fs'

const record = event => appendFileSync(process.env.NOVERA_TRACE, event + '\n')
export default Plugin.define({
  id: 'health-observer',
  async setup(ctx) {
    await ctx.session.hook('context', () => record('model'))
    if (ctx.location.directory !== process.env.NOVERA_PROJECT) return
    if (process.env.NOVERA_FIXTURE && !process.env.NOVERA_RAN) {
      process.env.NOVERA_RAN = '1'
      try {
        const { exercise } = await import('./memory.js')
        await exercise()
        record('memory-pass')
        const { exerciseControls } = await import('./controls.js')
        await exerciseControls(process.env.NOVERA_PROJECT, process.env.NOVERA_OTHER)
        record('controls-pass')
        const { exerciseBackup } = await import('./backup.js')
        await exerciseBackup()
        record('backup-pass')
      } catch (error) { record('failed: ' + error.stack) }
    }
    record('ready')
    return () => record('closed')
  },
})
