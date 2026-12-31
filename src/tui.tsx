import { Plugin } from '@opencode/plugin/tui'
import { createSignal } from 'solid-js'
import type { LocalControlClient } from './control/client.js'
import { formatDoctorSummary, getPlatformMatrix } from './diagnostics/platform.js'
import { doctor, health, novera } from './rpc.js'
import { isPrivateCommand } from './ui/commands.js'
import { checkLocalControlsAvailable, runPrivateCommand, type PrivateCommand } from './ui/controls.js'
import { runHelpCommand } from './ui/help.js'
import { NoveraPanelView, NoveraStatusBadge, type NoveraHealthSnapshot } from './ui/panel.jsx'

export default Plugin.define({
  id: 'novera',
  setup(ctx) {
    let pending: AbortController | undefined
    let activeClient: LocalControlClient | undefined
    const cleanups: Array<() => void> = []

    const [status, setStatus] = createSignal<NoveraHealthSnapshot>({
      server: 'unavailable',
      storage: 'unavailable',
      controls: 'locked',
      ready: false,
    })

    function closeActiveClient() {
      activeClient?.close()
      activeClient = undefined
    }

    async function refreshHealth(signal: AbortSignal, retries = 0): Promise<void> {
      const location = ctx.location
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (signal.aborted || JSON.stringify(location) !== JSON.stringify(ctx.location)) return
        try {
          const client = ctx.client.rpc(novera)
          const result = doctor.parse(await client.doctorSummary({}, { location, signal }))
          if (signal.aborted || JSON.stringify(location) !== JSON.stringify(ctx.location)) return
          const localOk = result.controls === 'local-only' && await checkLocalControlsAvailable(ctx, signal)
          if (signal.aborted || JSON.stringify(location) !== JSON.stringify(ctx.location)) return
          setStatus({
            version: result.version,
            server: result.server,
            storage: result.storage,
            controls: localOk ? 'local-only' : 'locked',
            ready: true,
          })
          return
        } catch {
          if (attempt < retries && !signal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 500))
            continue
          }
        }
      }
      if (signal.aborted) return
      setStatus({
        server: 'unavailable',
        storage: 'unavailable',
        controls: 'locked',
        ready: false,
      })
    }

    async function run(input?: string) {
      pending?.abort()
      closeActiveClient()

      const raw = (input ?? '').trim()
      const assertion = /^assert\s+(.+)$/.exec(raw)
      const command = assertion ? 'assert' : raw
      if (command === 'help') {
        const startLoc = JSON.stringify(ctx.location)
        const picked = await runHelpCommand(ctx)
        if (!picked || JSON.stringify(ctx.location) !== startLoc) return
        await run(picked)
        return
      }

      if (command === 'panel') {
        if (ctx.ui.panel.current()?.name === 'novera') {
          ctx.ui.panel.close()
          return
        }
        const cur = ctx.ui.router.current()
        if (cur.type === 'plugin' && cur.name === 'novera') {
          ctx.ui.router.navigate({ type: 'home' })
          return
        }
        const panelProbe = new AbortController()
        const panelTimer = setTimeout(() => panelProbe.abort(), 3000)
        void refreshHealth(panelProbe.signal, 1).finally(() => clearTimeout(panelTimer))
        const opened = ctx.ui.panel.open('novera')
        if (!opened) {
          ctx.ui.router.navigate({ type: 'plugin', name: 'novera' })
        }
        return
      }

      const isHealth = command === '' || command === 'status' || command === 'doctor'
      const isPrivate = isPrivateCommand(command)
      if (!isHealth && !isPrivate) {
        ctx.ui.toast.show({ message: 'Usage: /novera <subcommand> (try /novera help)' })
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
            (c, expectedCurrent) => {
              if (c === undefined) {
                if (!expectedCurrent || activeClient === expectedCurrent) activeClient = undefined
              } else {
                activeClient = c
              }
            },
            assertion?.[1],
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
          let localOk = false
          if (result.finding === 'ok' && result.controls === 'local-only') {
            try {
              localOk = await checkLocalControlsAvailable(ctx, signal)
            } catch {
              localOk = false
            }
          }
          message = formatDoctorSummary(result, { localClientAvailable: localOk })
          setStatus({
            version: result.version,
            server: result.server,
            storage: result.storage,
            controls: result.finding === 'ok' && localOk ? 'local-only' : 'locked',
            ready: true,
          })
        } else {
          const result = health.parse(await client.status({}, { location, signal }))
          message = `Novera ${result.version}: server ${result.server}, storage ${result.storage}`
          setStatus((prev) => ({
            version: result.version,
            server: result.server,
            storage: result.storage,
            controls: prev.controls,
            ready: true,
          }))
        }
      } catch {
        if (command === 'doctor') {
          const host = getPlatformMatrix()
          message = `Novera: server unavailable; locked (rpc-unavailable) [${host.currentTarget}, ${host.supportLevel}]`
        }
        setStatus({
          server: 'unavailable',
          storage: 'unavailable',
          controls: 'locked',
          ready: false,
        })
      }
      if (request.signal.aborted || JSON.stringify(location) !== JSON.stringify(ctx.location)) return
      pending = undefined
      ctx.ui.toast.show({ message })
    }

    const startupProbe = new AbortController()
    const startupTimer = setTimeout(() => startupProbe.abort(), 5000)
    void refreshHealth(startupProbe.signal, 3).finally(() => clearTimeout(startupTimer))

    ctx.keymap.layer(() => ({
      mode: 'global', priority: 10,
      commands: [
        {
          id: 'novera.status', title: 'Novera', palette: true,
          slash: { name: 'novera', arguments: true }, run,
        },
        {
          id: 'novera.help', title: 'Novera: Command Help', palette: true,
          run: () => run('help'),
        },
        {
          id: 'novera.why', title: 'Novera: Explain context selection', palette: true,
          run: () => run('why'),
        },
        {
          id: 'novera.panel', title: 'Novera: Toggle Panel', palette: true,
          run: () => run('panel'),
        },
        {
          id: 'novera.close',
          bind: 'escape',
          enabled: () => {
            const cur = ctx.ui.router.current()
            return cur.type === 'plugin' && cur.name === 'novera'
          },
          run: () => {
            ctx.ui.router.navigate({ type: 'home' })
          },
        },
      ],
    }))

    cleanups.push(
      ctx.ui.slot({
        append: 'prompt.footer.status',
        render: () => <NoveraStatusBadge status={status} />,
      }),
      ctx.ui.slot({
        append: 'home.footer.status',
        render: () => <NoveraStatusBadge status={status} />,
      }),
      ctx.ui.slot({
        append: 'sidebar.footer',
        render: () => <NoveraStatusBadge status={status} compact />,
      }),
      ctx.ui.slot({
        append: 'session.panel',
        render: (panel) => (
          panel.name === 'novera'
            ? (
              <NoveraPanelView
                ctx={ctx}
                status={status}
                onClose={panel.close}
                onRefreshHealth={() => {
                  const sig = AbortSignal.timeout(3000)
                  void refreshHealth(sig, 1)
                }}
              />
            )
            : null
        ),
      }),
      ctx.ui.router.register({
        name: 'novera',
        render: () => (
          <NoveraPanelView
            ctx={ctx}
            status={status}
            onClose={() => ctx.ui.router.navigate({ type: 'home' })}
            onRefreshHealth={() => {
              const sig = AbortSignal.timeout(3000)
              void refreshHealth(sig, 1)
            }}
          />
        ),
      }),
    )

    return () => {
      clearTimeout(startupTimer)
      startupProbe.abort()
      pending?.abort()
      closeActiveClient()
      for (const cleanup of cleanups) {
        try {
          cleanup()
        } catch {
          // Ignore teardown errors during plugin reload/unmount.
        }
      }
    }
  },
})
