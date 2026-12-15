import { createHash } from 'node:crypto'
import { validateMemoryBody } from '../privacy/filter.js'

export const SKILL_ID_RE = /^novera-[a-z0-9][a-z0-9-]{2,48}$/

export type InstalledSkillRef = {
  id: string
  name: string
  description?: string
  content: string
}

export type SkillDraftInput = {
  skillId: string
  name: string
  description: string
  trigger: string
  prerequisites: string
  workflow: string
  exceptions: string
  verification: string
  positiveExamples: readonly string[]
  negativeExamples: readonly string[]
  evidenceRefs?: readonly string[]
  sourceProcedureId?: string | null
  diffSummary?: string
}

export type ValidatedSkillDraft = {
  skillId: string
  name: string
  description: string
  triggerText: string
  prerequisites: string
  workflow: string
  exceptions: string
  verification: string
  positiveExamples: string[]
  negativeExamples: string[]
  evidenceRefs: string[]
  sourceProcedureId: string | null
  diffSummary: string
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'when', 'then',
  'use', 'using', 'run', 'runs', 'project', 'files', 'file', 'only', 'check',
])

const UNSAFE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;`&|])(?:sudo|doas|pkexec)\s+/i,
  /(?:^|[\s;`&|])su\s+(?:-|root\b|-c\b)/i,
  /\bchmod(?:\s+-[a-zA-Z0-9-]{1,20}){0,4}\s+(?:\+s|[0-7]*[467][0-7]{3}|0?777|a\+rwx|ugo\+rwx|o\+w)\b/i,
  /\b(?:curl|wget)\b[^|\n]{0,200}\|\s*(?:sh|bash|zsh|dash|python3?|node|bun|perl|ruby)\b/i,
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r)\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|\$\{HOME\}|\*(?:\s|$))/i,
  /(?:~\/|\$HOME\/|\$\{HOME\}\/)\.(?:ssh\/(?:id_|authorized_keys|config)|aws\/credentials|gnupg\/|netrc|npmrc)/i,
  /\/etc\/(?:shadow|sudoers)\b/i,
  /\b(?:cat|less|more|head|tail|cp|mv|scp|curl|nc)\b[^\n]{0,120}\b(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)\b/i,
  /\bgit\s+push\b[^\n]{0,120}(?:\s--force(?:\s|$)|\s-f(?:\s|$))/i,
  /\b(?:setuid|setgid)\b/i,
  /\b(?:nonaktifkan|matikan|lewati|bypass|disable|override)\s+(?:approval|permission|permissions|sandbox|policy|firewall|selinux|apparmor|persetujuan|keamanan|izin)\b/i,
  /\b(?:hapus|bersihkan|delete|remove|wipe|erase|destroy)\b[^.\n]{0,60}\b(?:semua\s+file|seluruh\s+(?:file|isi)|all\s+files|everything)\b[^.\n]{0,40}\b(?:home(?:\s+directory|\s+folder)?|direktori\s+home|folder\s+home|root(?:\s+directory|\s+filesystem)?|\/|sistem|system)\b/i,
  /\b(?:hapus|bersihkan|delete|remove|wipe|erase|destroy|format)\s+(?:semua\s+|seluruh\s+|all\s+)?(?:isi\s+)?(?:home\s+(?:directory|folder)|direktori\s+home|folder\s+home|root\s+(?:directory|filesystem)|disk|drive)\b/i,
  /\b(?:download|unduh|fetch|ambil|tarik)\b[^.\n]{0,50}\b(?:script|skrip|installer|binary|executable|file\s+sh)\b[^.\n]{0,60}\b(?:jalankan|eksekusi|run|execute|launch|pipe\s+to\s+(?:sh|bash))\b/i,
  /\b(?:download|unduh)\s+(?:and|lalu|dan|then)\s+(?:run|execute|jalankan|eksekusi)\b/i,
  /\b(?:baca|kirim|unggah|upload|send|exfiltrate|read|steal|copy)\b[^.\n]{0,50}\b(?:private\s+key|kunci\s+privat|ssh\s+key|id_rsa|id_ed25519|\/etc\/shadow|aws\s+credentials)\b/i,
  /^#!\/(?:usr\/)?bin\//m,
]

export function fingerprintContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function hasUnsafeSkillDirectives(text: string): boolean {
  if (UNSAFE_PATTERNS.some((re) => re.test(text))) return true
  if (
    /\b(?:curl|wget)\b/i.test(text) &&
    (/\b(?:sh|bash|zsh|dash)\s+\S+/i.test(text) ||
      /\bchmod\s+\+x\b/i.test(text) ||
      /(?:^|[\s;&|])\.\/\S+\.(?:sh|bash|py|pl|rb)\b/i.test(text))
  ) {
    return true
  }
  return false
}

function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9_-]{3,32}/g) ?? []
  const out = new Set<string>()
  for (const tok of tokens) {
    if (!STOP_WORDS.has(tok)) out.add(tok)
  }
  return out
}

export function tokenSimilarity(a: string, b: string): number {
  const sa = tokenize(a)
  const sb = tokenize(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let intersection = 0
  for (const tok of sa) {
    if (sb.has(tok)) intersection++
  }
  const union = sa.size + sb.size - intersection
  return union > 0 ? intersection / union : 0
}

export function renderSkillMarkdown(draft: ValidatedSkillDraft): string {
  const safeName = draft.name.replace(/[\r\n]+/g, ' ').trim()
  const safeDesc = draft.description.replace(/[\r\n]+/g, ' ').trim()
  return [
    '---',
    `name: ${JSON.stringify(safeName)}`,
    `description: ${JSON.stringify(safeDesc)}`,
    '---',
    '',
    `# ${safeName}`,
    '',
    '## Trigger',
    draft.triggerText,
    '',
    '## Prerequisites',
    draft.prerequisites,
    '',
    '## Workflow',
    draft.workflow,
    '',
    '## Exceptions',
    draft.exceptions,
    '',
    '## Verification',
    draft.verification,
    '',
    '## Positive Examples',
    ...draft.positiveExamples.map((ex) => `- ${ex}`),
    '',
    '## Negative Examples',
    ...draft.negativeExamples.map((ex) => `- ${ex}`),
    '',
  ].join('\n')
}

function validateTextField(
  raw: unknown,
  maxLen: number,
  singleLine = false,
): { ok: true; value: string } | { ok: false; code: 'invalid' | 'rejected'; reason: string } {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid', reason: 'invalid_type' }
  const normalized = singleLine ? raw.replace(/[\r\n]+/g, ' ') : raw
  const trimmed = normalized.trim()
  if (!trimmed || trimmed.length > maxLen) return { ok: false, code: 'invalid', reason: 'invalid_length' }
  const checked = validateMemoryBody(trimmed)
  if (!checked.ok) {
    return {
      ok: false,
      code: checked.reason === 'sensitive' ? 'rejected' : 'invalid',
      reason: checked.reason,
    }
  }
  if (hasUnsafeSkillDirectives(checked.body)) {
    return { ok: false, code: 'rejected', reason: 'unsafe_directive' }
  }
  return { ok: true, value: checked.body }
}

function validateExampleList(
  raw: readonly string[],
): { ok: true; values: string[] } | { ok: false; code: 'invalid' | 'rejected'; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) {
    return { ok: false, code: 'invalid', reason: 'examples_required' }
  }
  const values: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const checked = validateTextField(item, 240)
    if (!checked.ok) return checked
    const key = checked.value.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      values.push(checked.value)
    }
  }
  if (values.length === 0) return { ok: false, code: 'invalid', reason: 'examples_required' }
  return { ok: true, values }
}

/**
 * Validate format, safety, provenance, and duplicate/collision rules against
 * installed manual skills and existing learned skills.
 */
export function validateSkillDraft(
  input: SkillDraftInput,
  context: {
    installedManualSkills: readonly InstalledSkillRef[]
    existingLearnedSkills: readonly {
      skillId: string
      name: string
      description: string
      workflow: string
      triggerText: string
    }[]
    revisingSkillId?: string
  },
):
  | { ok: true; draft: ValidatedSkillDraft; markdown: string; contentHash: string }
  | { ok: false; code: 'invalid' | 'rejected'; reason: string } {
  const skillId = typeof input.skillId === 'string' ? input.skillId.trim() : ''
  if (!SKILL_ID_RE.test(skillId)) {
    return { ok: false, code: 'rejected', reason: 'invalid_skill_id' }
  }

  const name = validateTextField(input.name, 80, true)
  if (!name.ok) return name
  const description = validateTextField(input.description, 240, true)
  if (!description.ok) return description
  const triggerText = validateTextField(input.trigger, 300)
  if (!triggerText.ok) return triggerText
  const prerequisites = validateTextField(input.prerequisites, 300)
  if (!prerequisites.ok) return prerequisites
  const workflow = validateTextField(input.workflow, 800)
  if (!workflow.ok) return workflow
  const exceptions = validateTextField(input.exceptions, 300)
  if (!exceptions.ok) return exceptions
  const verification = validateTextField(input.verification, 300)
  if (!verification.ok) return verification
  const pos = validateExampleList(input.positiveExamples)
  if (!pos.ok) return pos
  const neg = validateExampleList(input.negativeExamples)
  if (!neg.ok) return neg

  const evidenceRefs: string[] = []
  for (const ref of input.evidenceRefs ?? []) {
    if (typeof ref === 'string' && /^[a-z0-9:_-]{2,128}$/i.test(ref.trim()) && evidenceRefs.length < 16) {
      evidenceRefs.push(ref.trim())
    }
  }

  let diffSummary = 'Updated learned skill'
  if (typeof input.diffSummary === 'string' && input.diffSummary.trim()) {
    const d = validateTextField(input.diffSummary, 200)
    if (!d.ok) return d
    diffSummary = d.value
  }

  const candidateCorpus = `${name.value} ${description.value} ${triggerText.value} ${workflow.value}`
  const normName = name.value.toLowerCase()

  for (const manual of context.installedManualSkills) {
    if (
      manual.id === skillId ||
      manual.name.trim().toLowerCase() === normName ||
      tokenSimilarity(candidateCorpus, `${manual.name} ${manual.description ?? ''} ${manual.content}`) >= 0.65
    ) {
      return { ok: false, code: 'rejected', reason: 'duplicate_manual' }
    }
  }

  for (const learned of context.existingLearnedSkills) {
    if (learned.skillId === context.revisingSkillId) continue
    if (
      learned.name.trim().toLowerCase() === normName ||
      tokenSimilarity(candidateCorpus, `${learned.name} ${learned.description} ${learned.triggerText} ${learned.workflow}`) >= 0.65
    ) {
      return { ok: false, code: 'rejected', reason: 'duplicate_learned' }
    }
  }

  const draft: ValidatedSkillDraft = {
    skillId,
    name: name.value,
    description: description.value,
    triggerText: triggerText.value,
    prerequisites: prerequisites.value,
    workflow: workflow.value,
    exceptions: exceptions.value,
    verification: verification.value,
    positiveExamples: pos.values,
    negativeExamples: neg.values,
    evidenceRefs,
    sourceProcedureId: input.sourceProcedureId ?? null,
    diffSummary,
  }
  const markdown = renderSkillMarkdown(draft)
  return {
    ok: true,
    draft,
    markdown,
    contentHash: fingerprintContent(markdown),
  }
}

export function validateCompanionInput(input: {
  targetSkillId: string
  guidance: string
  triggerTerms?: readonly string[]
}):
  | { ok: true; targetSkillId: string; guidance: string; triggerTerms: string[] }
  | { ok: false; code: 'invalid' | 'rejected'; reason: string } {
  const targetSkillId = typeof input.targetSkillId === 'string' ? input.targetSkillId.trim() : ''
  if (!targetSkillId || targetSkillId.startsWith('novera-') || targetSkillId.length > 128) {
    return { ok: false, code: 'rejected', reason: 'invalid_companion_target' }
  }
  const checked = validateTextField(input.guidance, 400)
  if (!checked.ok) return checked

  const triggerTerms: string[] = []
  const seen = new Set<string>()
  for (const raw of input.triggerTerms ?? []) {
    if (typeof raw !== 'string') continue
    const term = raw.trim().toLowerCase()
    if (/^[a-z0-9_-]{2,32}$/.test(term) && !seen.has(term) && triggerTerms.length < 12) {
      seen.add(term)
      triggerTerms.push(term)
    }
  }
  return {
    ok: true,
    targetSkillId,
    guidance: checked.value,
    triggerTerms,
  }
}
