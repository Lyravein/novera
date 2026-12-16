import { usePlugin } from '@opencode/plugin/gui'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import {
  callControl,
  confirmAndCommitDesktop,
  getActiveTarget,
  probeControl,
  runDesktopCommand,
  type DesktopTarget,
} from './actions.js'

type PreviewData = {
  readonly planId: string
  readonly planHash: string
  readonly scopeKind: 'project' | 'global'
  readonly action: string
  readonly summary: string
  readonly consequences: string
}

type LearningSettings = {
  readonly inferenceMode: 'auto' | 'custom' | 'local' | 'offline'
  readonly customModel: string | null
  readonly paused: boolean
  readonly localOnlyDisclosure: boolean
}

type EvolutionMode = 'automatic' | 'semi-automatic' | 'manual'

export function NoveraSettingsPage() {
  const ctx = usePlugin()
  const [loading, setLoading] = createSignal(true)
  const [available, setAvailable] = createSignal(false)
  const [learning, setLearning] = createSignal<LearningSettings>({
    inferenceMode: 'auto',
    customModel: null,
    paused: false,
    localOnlyDisclosure: false,
  })
  const [skillMode, setSkillMode] = createSignal<EvolutionMode>('semi-automatic')
  const [nonce, setNonce] = createSignal(0)

  const activeTarget = (): DesktopTarget | undefined => getActiveTarget(ctx)

  createEffect(() => {
    void nonce()
    const target = activeTarget()
    const ac = new AbortController()
    onCleanup(() => ac.abort())

    if (!target) {
      setAvailable(false)
      setLoading(false)
      return
    }

    setLoading(true)
    void (async () => {
      try {
        const probe = await probeControl(ctx, target, ac.signal)
        if (ac.signal.aborted) return
        if (!probe.available) {
          setAvailable(false)
          return
        }
        const [learnRes, skillRes] = await Promise.all([
          callControl<{ settings: LearningSettings }>(ctx, target, 'read.learning', { scopeKind: 'project' }, ac.signal),
          callControl<{ settings: { evolutionMode: EvolutionMode } }>(
            ctx,
            target,
            'read.skills',
            { scopeKind: 'project', includeDisabled: false },
            ac.signal,
          ),
        ])
        if (ac.signal.aborted) return
        setAvailable(true)
        if (learnRes.ok) setLearning(learnRes.data.settings)
        if (skillRes.ok) setSkillMode(skillRes.data.settings.evolutionMode)
      } finally {
        if (!ac.signal.aborted) setLoading(false)
      }
    })()
  })

  const refresh = () => setNonce((n) => n + 1)

  const updateLearning = async (patch: {
    inferenceMode?: LearningSettings['inferenceMode']
    customModel?: string | null
    paused?: boolean
    localOnlyDisclosure?: boolean
  }) => {
    const target = activeTarget()
    if (!target) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'settings.update',
      scopeKind: 'project',
      ...patch,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') {
      ctx.toast.show({ title: 'Novera settings updated', variant: 'success' })
      refresh()
    }
  }

  const updateSkillMode = async (mode: EvolutionMode) => {
    const target = activeTarget()
    if (!target) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'skill.settings',
      scopeKind: 'project',
      evolutionMode: mode,
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') {
      ctx.toast.show({ title: 'Skill evolution mode updated', variant: 'success' })
      refresh()
    }
  }

  const runRetention = async () => {
    const target = activeTarget()
    if (!target) return
    const prev = await callControl<PreviewData>(ctx, target, 'preview', {
      type: 'retention.run',
      scopeKind: 'project',
    })
    if (!prev.ok) return
    const outcome = await confirmAndCommitDesktop(ctx, target, prev.data)
    if (outcome === 'committed') ctx.toast.show({ title: 'Retention sweep complete', variant: 'success' })
  }

  return (
    <ctx.ui.SettingsLayout
      title="Novera"
      description="Local-first memory, continuity, adaptive learning, and skill evolution."
      actions={
        <ctx.ui.Button size="small" onClick={() => void runDesktopCommand(ctx, 'help')}>
          Commands
        </ctx.ui.Button>
      }
    >
      <Show when={!loading()} fallback={<ctx.ui.Loader size="normal" />}>
        <Show
          when={available()}
          fallback={
            <ctx.ui.SettingsSection title="Status">
              <ctx.ui.SettingsRow
                id="novera-locked"
                title="Private controls locked"
                description="Open a local project session on Linux to configure Novera learning and skill settings."
              >
                <ctx.ui.Button size="small" onClick={() => void runDesktopCommand(ctx, 'doctor')}>
                  Run Doctor
                </ctx.ui.Button>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>
          }
        >
          <ctx.ui.SettingsSection title="Learning & Privacy">
            <ctx.ui.SettingsRow
              id="novera-inference"
              title="Inference mode"
              description="Model selection policy for background reflection."
            >
              <ctx.ui.Select
                label="Inference mode"
                options={[
                  { value: 'auto', label: 'auto (verified free)' },
                  { value: 'local', label: 'local only' },
                  { value: 'offline', label: 'offline (no extra calls)' },
                  { value: 'custom', label: 'custom' },
                ]}
                value={learning().inferenceMode}
                onChange={(value) => {
                  if (value === 'custom') {
                    void ctx.dialogs
                      .prompt({ title: 'Custom reflection model (provider/model)', placeholder: 'provider/model' })
                      .then((entered) => {
                        if (entered) void updateLearning({ inferenceMode: 'custom', customModel: entered })
                      })
                    return
                  }
                  void updateLearning({ inferenceMode: value, customModel: null })
                }}
              />
            </ctx.ui.SettingsRow>

            <ctx.ui.SettingsRow
              id="novera-pause"
              title="Pause learning"
              description="Stop collecting new episodes and background reflection jobs."
            >
              <ctx.ui.Switch
                label="Pause learning"
                hideLabel
                checked={learning().paused}
                onChange={(checked) => void updateLearning({ paused: checked })}
              />
            </ctx.ui.SettingsRow>

            <ctx.ui.SettingsRow
              id="novera-local-disclosure"
              title="Local-only disclosure"
              description="Suppress Novera context injections on remote models."
            >
              <ctx.ui.Switch
                label="Local-only disclosure"
                hideLabel
                checked={learning().localOnlyDisclosure}
                onChange={(checked) => void updateLearning({ localOnlyDisclosure: checked })}
              />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>

          <ctx.ui.SettingsSection title="Skill Evolution">
            <ctx.ui.SettingsRow
              id="novera-skill-mode"
              title="Skill evolution mode"
              description="Controls whether validated learned skills promote automatically or stage as drafts."
            >
              <ctx.ui.Select
                label="Skill evolution mode"
                options={[
                  { value: 'automatic', label: 'automatic' },
                  { value: 'semi-automatic', label: 'semi-automatic' },
                  { value: 'manual', label: 'manual' },
                ]}
                value={skillMode()}
                onChange={(value) => void updateSkillMode(value)}
              />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>

          <ctx.ui.SettingsSection title="Maintenance">
            <ctx.ui.SettingsRow
              id="novera-retention"
              title="Run retention sweep"
              description="Archive stale candidates and purge expired episodes and completed checkpoints."
            >
              <ctx.ui.Button size="small" onClick={() => void runRetention()}>
                Run Sweep
              </ctx.ui.Button>
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              id="novera-backup"
              title="Export ZIP backup"
              description="Create a portable 0600 ZIP archive of scoped memories and evidence."
            >
              <ctx.ui.Button size="small" onClick={() => void runDesktopCommand(ctx, 'backup')}>
                Export
              </ctx.ui.Button>
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              id="novera-report"
              title="Diagnostic report"
              description="View a privacy-sanitized aggregate summary."
            >
              <ctx.ui.Button size="small" onClick={() => void runDesktopCommand(ctx, 'report')}>
                View Report
              </ctx.ui.Button>
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
        </Show>
      </Show>
    </ctx.ui.SettingsLayout>
  )
}
