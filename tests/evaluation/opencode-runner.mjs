import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fixture, grade } from './live-abd-benchmark.mjs'
import { guide } from './corpus.mjs'

function command(binary, args, options = {}) {
  return spawnSync(binary, args, { timeout: 240000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], ...options })
}

export function measure(live) {
  const checks = {}
  if (live) {
    const pass = (bin, args) => command(bin, args, { stdio: 'ignore' }).status === 0
    checks.build = pass('npm', ['run', 'build']) && pass('git', ['diff', '--check'])
    checks.boundaries = pass('npm', ['run', 'check:boundaries'])
    checks.node = pass(process.execPath, ['--test', 'tests/health/*.test.js', 'tests/evaluation/*.test.js'])
    checks.privacy = pass(process.execPath, ['--test', 'tests/health/purge-canary.test.js', 'tests/health/session-purge.test.js',
      'tests/health/admission-ui.test.js', 'tests/health/auto-save.test.js', 'tests/health/privacy.test.js'])
    checks.bun = pass('bun', ['test', 'tests/health/admission-trace-bun.smoke.mjs'])
    checks.health = pass('python3', ['tests/health/run.py'])
    checks.audit = pass('python3', ['tests/integration/live-payload-audit.py'])
  }
  const result = command('bun', ['test', './tests/evaluation/eval-v0.bun.mjs'])
  const line = result.stdout?.split('\n').find(s => s.startsWith('NOVERA_EVAL='))
  if (result.status !== 0 || !line) throw Error('Offline measurements missing')
  return { checks, offline: JSON.parse(line.slice('NOVERA_EVAL='.length)) }
}

export function prepareSnapshot(home, scenario, arm) {
  const project = join(home, 'project')
  const plugin = join(home, 'observer')
  const config = join(home, '.config', 'opencode')
  for (const path of [project, plugin, config]) mkdirSync(path, { recursive: true, mode: 0o700 })
  const write = (dir, file, data) => writeFileSync(join(dir, file), data, { flag: 'wx', mode: 0o600 })
  for (const [name, body] of Object.entries(fixture.files)) {
    if (!/^[a-zA-Z0-9-]+\.(txt|md)$/.test(name)) throw Error('Invalid project snapshot')
    write(project, name, body)
  }
  if (arm === 'B') write(project, 'AGENTS.md', guide)
  write(plugin, 'package.json', JSON.stringify({ name: 'novera-abd', type: 'module', exports: { '.': './index.js' } }))
  const entry = new URL('./live-plugin.mjs', import.meta.url)
  write(plugin, 'index.js', 'import { setup } from ' + JSON.stringify(entry.href) + '\nexport default { id: "novera-abd", setup }\n')
  const permissions = [{ action: '*', resource: '*', effect: 'deny' },
    ...Object.keys(fixture.files).map(resource => ({ action: 'read', resource, effect: 'allow' }))]
  const model = fixture.model.slice('9router/'.length)
  write(config, 'opencode.json', JSON.stringify({ model: fixture.model, plugin: [pathToFileURL(plugin).href],
    share: 'disabled', snapshots: false, automations: false, permissions,
    agents: { 'novera-eval': { mode: 'primary', steps: fixture.maxSteps, permissions,
      system: 'Answer the user using available project context. Use read only when needed.' } },
    providers: { '9router': { package: '@opencode/ai/providers/openai-compatible', env: ['NOVERA_EVAL_9ROUTER_API_KEY'],
      settings: { baseURL: 'https://api.lyravein.my.id/v1' }, models: { [model]: {} } } } }))
  const env = { PATH: '/usr/bin:/bin', HOME: home, XDG_RUNTIME_DIR: home, XDG_DATA_HOME: join(home, 'data'),
    LOCALAPPDATA: join(home, 'data'), TMPDIR: home, OPENCODE_DISABLE_AUTOUPDATE: 'true', NOVERA_ARM: arm, NOVERA_CASE: scenario.id }
  return { cwd: project, env }
}

// Read only the final answer and numeric usage in memory. No transcript or diagnostic stream is retained.
export function extractAnswer(output) {
  let answer = '', usage = 0, hasUsage = false
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (event.type === 'error') throw Error('Host run failed')
    if (event.type === 'text') answer = event.part?.text ?? event.text ?? ''
    const total = event.part?.tokens?.total ?? event.usage?.total
    if (Number.isSafeInteger(total) && total >= 0) { usage += total; hasUsage = true }
  }
  if (typeof answer !== 'string' || !answer.trim()) throw Error('No completed answer')
  return { answer, modelTokens: hasUsage ? usage : null }
}

export function runLive(scenario, arm) {
  const home = mkdtempSync(join(tmpdir(), 'novera-abd-'))
  const base = { mode: 'live', model: fixture.model, complete: false }
  try {
    const options = prepareSnapshot(home, scenario, arm)
    const binary = process.env.NOVERA_OPENCODE_BIN || 'opencode'
    if (binary !== 'opencode' && !isAbsolute(binary)) return { ...base, reason: 'binary' }
    const host = command(binary, ['--version'], options).stdout?.trim().replace(/^opencode v?/, '')
    if (host !== fixture.host) return { ...base, reason: 'version' }
    if (command('git', ['init', '-q'], options).status !== 0) return { ...base, reason: 'snapshot' }
    // Only the isolated OpenCode provider can use the dedicated environment binding.
    if (Object.hasOwn(process.env, 'NOVERA_EVAL_9ROUTER_API_KEY')) {
      options.env.NOVERA_EVAL_9ROUTER_API_KEY = process.env.NOVERA_EVAL_9ROUTER_API_KEY
    }
    const result = command(binary, ['run', '--standalone', '--archived', '--log-level', 'none', '--agent', 'novera-eval',
      '--model', fixture.model, '--format', 'json', scenario.prompt], { ...options, timeout: fixture.timeoutMs })
    const file = join(home, 'counts.json')
    const summary = existsSync(file) && JSON.parse(readFileSync(file, 'utf8'))
    if (!summary?.valid || !summary.steps || result.status !== 0) return { ...base, host,
      reason: result.error?.code === 'ETIMEDOUT' ? 'timeout' : 'host-or-provider', privacyLeaks: summary?.privacyLeaks ?? 0 }
    const { reads, steps, routineContinuations, midTurnMutations, irrelevantInjections, privacyLeaks, overhead } = summary
    const { answer, modelTokens } = extractAnswer(result.stdout)
    const scores = grade(scenario, answer, reads.map(r => ({ ...r, name: Object.keys(fixture.files)[r.file] })))
    return { ...base, host, complete: true, steps, routineContinuations, midTurnMutations, irrelevantInjections,
      privacyLeaks, overhead, modelTokens, ...scores }
  } catch { return { ...base, reason: 'incomplete' } }
  finally { rmSync(home, { recursive: true, force: true }) }
}
