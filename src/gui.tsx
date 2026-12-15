import { Command, ComposerPill, MenuItem, Panel, Plugin, SettingsPage, Style, type ComposerPillTone } from '@opencode/plugin/gui'
import { createEffect, createSignal, onCleanup } from 'solid-js'
import { doctor, novera } from './rpc.js'
import { probeControl, runDesktopCommand } from './gui/actions.js'
import { setupNoveraMain } from './gui/main.js'
import { NoveraDesktopPanel } from './gui/panel.jsx'
import { NoveraSettingsPage } from './gui/settings.jsx'
import css from './gui/styles.css?inline'

export default Plugin.define({
  i18n: {
    en: {
      title: 'Novera',
      panel: 'Novera Side Panel',
      help: 'Novera: Command Help',
    },
  },
  main: setupNoveraMain,
  setup(ctx) {
    ctx.add(Style, css)

    const [pillTone, setPillTone] = createSignal<ComposerPillTone | undefined>(undefined)

    createEffect(() => {
      const session = ctx.sessions.current()
      const dir = session?.location?.directory
      if (!session || !dir) {
        setPillTone(undefined)
        return
      }
      const ac = new AbortController()
      onCleanup(() => ac.abort())
      void (async () => {
        try {
          const doc = doctor.parse(
            await session.server.client
              .rpc(novera)
              .doctorSummary({}, { location: { directory: dir }, signal: ac.signal }),
          )
          if (ac.signal.aborted) return
          if (doc.finding !== 'ok') {
            setPillTone('danger')
            return
          }
          const probe = await probeControl(ctx, { serverId: session.server.id, directory: dir }, ac.signal)
          if (ac.signal.aborted) return
          setPillTone(probe.available ? 'success' : 'warning')
        } catch {
          if (!ac.signal.aborted) setPillTone('danger')
        }
      })()
    })

    const run = (cmd?: string) => void runDesktopCommand(ctx, cmd)

    ctx.add(Command, {
      id: 'novera',
      title: 'Novera',
      description: 'Run a /novera subcommand (status, help, remember, memory, handoff, stats, doctor)',
      keywords: 'novera memory continuity learning skills',
      group: 'Novera',
      featured: true,
      slash: { name: 'novera', arguments: true },
      run: (input) => run(input),
    })

    ctx.add(Command, {
      id: 'help',
      title: 'Novera: Command Help',
      description: 'Browse and run all /novera subcommands',
      keywords: 'novera help commands',
      group: 'Novera',
      featured: true,
      run: () => run('help'),
    })

    ctx.add(Command, {
      id: 'panel',
      title: 'Novera: Toggle Side Panel',
      description: 'Open or close the Novera session side panel',
      keywords: 'novera panel sidebar memory',
      group: 'Novera',
      featured: true,
      run: () => run('panel'),
    })

    const quickPalette: ReadonlyArray<{ id: string; title: string; cmd: string; desc: string }> = [
      { id: 'remember', title: 'Novera: Remember Note', cmd: 'remember', desc: 'Save an explicit project memory' },
      { id: 'memory', title: 'Novera: Browse Memories', cmd: 'memory', desc: 'Inspect stored project or global memories' },
      { id: 'handoff', title: 'Novera: Save Handoff', cmd: 'handoff', desc: 'Save a worktree-scoped session checkpoint' },
      { id: 'resume', title: 'Novera: Resume Handoff', cmd: 'resume', desc: 'Resume an open handoff checkpoint' },
      { id: 'stats', title: 'Novera: Diagnostics & Stats', cmd: 'stats', desc: 'Inspect retrieval latency and store counts' },
      { id: 'doctor', title: 'Novera: Doctor Health Check', cmd: 'doctor', desc: 'Check SQLite and local IPC readiness' },
      { id: 'settings', title: 'Novera: Open Settings', cmd: 'settings', desc: 'Open Novera settings page' },
    ]
    for (const item of quickPalette) {
      ctx.add(Command, {
        id: item.id,
        title: item.title,
        description: item.desc,
        group: 'Novera',
        run: () => run(item.cmd),
      })
    }

    ctx.add(Panel, {
      id: 'main',
      region: 'side',
      width: 360,
      list: (input) =>
        input.open.includes('main')
          ? [{ id: 'main', title: 'Novera', closable: 'hover', tabbable: true }]
          : [],
      render: (props) => (
        <NoveraDesktopPanel
          session={props.session}
          onRun={(cmd) => run(cmd)}
          onOpenSettings={() => ctx.layout.settings(ctx.id)}
        />
      ),
    })

    ctx.add(MenuItem, {
      menu: 'session.panel',
      id: 'open',
      title: 'Novera',
      icon: 'brain',
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.layout.open(`${ctx.id}:main`, session)
      },
    })

    ctx.add(SettingsPage, {
      id: ctx.id,
      title: 'Novera',
      icon: 'brain',
      entries: [
        { id: 'novera-inference', title: 'Inference mode', description: 'Reflection model policy', keywords: 'novera auto local offline' },
        { id: 'novera-pause', title: 'Pause learning', description: 'Stop episode collection', keywords: 'novera pause' },
        { id: 'novera-local-disclosure', title: 'Local-only disclosure', description: 'Suppress remote context', keywords: 'novera privacy' },
        { id: 'novera-skill-mode', title: 'Skill evolution mode', description: 'Automatic or manual skill promotion', keywords: 'novera skills' },
        { id: 'novera-retention', title: 'Run retention sweep', description: 'Archive stale candidates', keywords: 'novera retention' },
        { id: 'novera-backup', title: 'Export ZIP backup', description: 'Create portable backup', keywords: 'novera backup' },
        { id: 'novera-report', title: 'Diagnostic report', description: 'Sanitized aggregate summary', keywords: 'novera report' },
      ],
      render: () => <NoveraSettingsPage />,
    })

    ctx.add(ComposerPill, () => ({
      id: 'status',
      show: () => ({
        icon: 'brain',
        tone: pillTone(),
        label: 'Novera',
        title: 'Novera Quick Actions',
        rows: [
          { id: 'panel', label: 'Toggle Side Panel', icon: 'sidebar', run: () => run('panel') },
          { id: 'remember', label: 'Remember Note', icon: 'plus', run: () => run('remember') },
          { id: 'handoff', label: 'Save Handoff', icon: 'branch', run: () => run('handoff') },
          { id: 'help', label: 'All Commands', icon: 'help', run: () => run('help') },
          { id: 'settings', label: 'Settings', icon: 'settings-gear', run: () => run('settings') },
        ],
      }),
    }))
  },
})
