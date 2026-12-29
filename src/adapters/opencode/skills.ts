import type { Plugin } from '@opencode/plugin'
import { reconcileCompanions } from '../../skills/companions.js'
import { publishedSkillPath, reconcilePublishedSkills } from '../../skills/publisher.js'
import type { InstalledSkillRef } from '../../skills/validator.js'
import type { ResolvedProjectScope } from '../../storage/scope.js'
import type { SkillStore } from '../../storage/skill-store.js'

type ServerContext = Parameters<Parameters<typeof Plugin.define>[0]['setup']>[0]

function toManualRefs(list: ReadonlyArray<{ id: string; name: string; description?: string; content: string }>): InstalledSkillRef[] {
  return list
    .filter((s) => !s.id.startsWith('novera-'))
    .map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      content: s.content,
    }))
}

export async function attachSkillAdapter(deps: {
  ctx: ServerContext
  scope: ResolvedProjectScope
  skills: SkillStore
  skillsRootDir: () => string
}): Promise<{
  companionsReady(): boolean
  getInstalledManualSkills(): readonly InstalledSkillRef[]
  refreshManualSkills(): Promise<readonly InstalledSkillRef[]>
  syncAndReload(): Promise<void>
  dispose(): Promise<void>
}> {
  const { ctx, scope, skills, skillsRootDir } = deps
  let latestManualSkills: InstalledSkillRef[] = []

  function activeSkillEntries() {
    return skills
      .listSkills(scope.id, { includeDisabled: false, limit: 50 })
      .filter((s) => s.status === 'active' && s.activeContent)
      .map((s) => ({
        skill: s,
        version: s.activeContent!,
      }))
  }

  function reconcileDisk() {
    try {
      const root = skillsRootDir()
      const entries = activeSkillEntries().map(({ skill, version }) => ({
        skillId: skill.skillId,
        content: version.content,
        contentHash: version.contentHash,
      }))
      reconcilePublishedSkills(root, scope.id, entries)
    } catch {
      // Keep host usable on disk errors.
    }
  }

  reconcileDisk()

  if (!ctx.skill?.transform) {
    return {
      companionsReady: () => false,
      getInstalledManualSkills: () => latestManualSkills,
      async refreshManualSkills() {
        return latestManualSkills
      },
      async syncAndReload() {
        reconcileDisk()
      },
      async dispose() {},
    }
  }

  const ac = new AbortController()
  let manualSkillsDirty = true
  let refreshGeneration = 0
  let reloading = 0

  async function refreshManualSkills(): Promise<readonly InstalledSkillRef[]> {
    manualSkillsDirty = true
    const generation = ++refreshGeneration
    try {
      if (ctx.skill?.list && !ac.signal.aborted) {
        const res = await ctx.skill.list({ location: { directory: scope.directory } })
        if (generation !== refreshGeneration || ac.signal.aborted) return latestManualSkills
        const list = Array.isArray(res) ? res : res?.data
        if (!Array.isArray(list)) return latestManualSkills
        const manual = toManualRefs(list)
        reconcileCompanions({ store: skills, scope: scope.id, installedManualSkills: manual })
        latestManualSkills = manual
        manualSkillsDirty = false
      }
    } catch {
      // A failed refresh leaves companion guidance unavailable until reconciliation succeeds.
    }
    return latestManualSkills
  }

  async function reloadAndRefresh() {
    refreshGeneration++
    manualSkillsDirty = true
    reloading++
    try {
      await ctx.skill?.reload?.()
      await refreshManualSkills()
    } catch {
      // Invalidate any list requests started while the reload was in flight.
      refreshGeneration++
      manualSkillsDirty = true
    } finally {
      reloading--
    }
  }

  const reg = await ctx.skill.transform((editor) => {
    try {
      const editorManual = toManualRefs(editor.list())
      if (editorManual.length > latestManualSkills.length) {
        latestManualSkills = editorManual
      }
      reconcileDisk()

      const root = skillsRootDir()
      for (const { skill, version } of activeSkillEntries()) {
        if (editor.get(skill.skillId)) continue
        const path = publishedSkillPath(root, scope.id, skill.skillId)
        editor.add({
          id: skill.skillId as Parameters<typeof editor.add>[0]['id'],
          name: skill.name as Parameters<typeof editor.add>[0]['name'],
          description: skill.description,
          autoinvoke: false,
          path: path as Parameters<typeof editor.add>[0]['path'],
          content: version.content,
        })
      }
    } catch {
      // Never break host skill loading.
    }
  })

  await reloadAndRefresh()

  if (ctx.event?.subscribe) {
    ;(async () => {
      for await (const _ev of ctx.event.subscribe({ types: ['skill.updated'], signal: ac.signal })) {
        void refreshManualSkills()
      }
    })().catch(() => {})
  }

  return {
    companionsReady: () => !manualSkillsDirty && reloading === 0 && !ac.signal.aborted,
    getInstalledManualSkills: () => latestManualSkills,
    refreshManualSkills,
    async syncAndReload() {
      reconcileDisk()
      await reloadAndRefresh()
    },
    async dispose() {
      ac.abort()
      await reg.dispose()
    },
  }
}
