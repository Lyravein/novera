import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import {
  deterministicUuid,
  extractCommandFromToolInput,
  extractVerifiedProjectFacts,
  isSuccessfulToolResult,
} from '../../dist/learning/capture.js'
import {
  buildSearchTerms,
  extractUserObjectiveText,
  formatReferenceBlock,
  NOVERA_REF_CLOSE,
  NOVERA_REF_OPEN,
} from '../../dist/retrieval/query.js'

test('extractVerifiedProjectFacts extracts normalized enums and drops env secrets', () => {
  assert.deepEqual(extractVerifiedProjectFacts('npx vitest run'), { runner: 'vitest' })
  assert.deepEqual(extractVerifiedProjectFacts('pnpm exec jest --ci'), { manager: 'pnpm', runner: 'jest' })
  assert.deepEqual(
    extractVerifiedProjectFacts('API_KEY=CANARY_SECRET_123 python3 -m pytest tests/'),
    { runner: 'pytest' },
  )
  assert.deepEqual(extractVerifiedProjectFacts('npm test && yarn build'), { manager: 'yarn' })
  assert.deepEqual(extractVerifiedProjectFacts('bun test'), { manager: 'bun', runner: 'bun-test' })
  assert.deepEqual(extractVerifiedProjectFacts('cargo test'), { manager: 'cargo', runner: 'cargo-test' })
  assert.deepEqual(extractVerifiedProjectFacts('go test ./...'), { manager: 'go', runner: 'go-test' })
  assert.deepEqual(extractVerifiedProjectFacts('node --test tests/'), { runner: 'node-test' })
  assert.deepEqual(extractVerifiedProjectFacts('uv run pytest -q'), { manager: 'uv', runner: 'pytest' })
  assert.deepEqual(extractVerifiedProjectFacts('poetry install'), { manager: 'poetry' })
  assert.deepEqual(extractVerifiedProjectFacts('echo vitest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('ls -la'), {})
  assert.deepEqual(extractVerifiedProjectFacts(''), {})
  assert.equal(
    JSON.stringify(extractVerifiedProjectFacts('API_KEY=CANARY_SECRET_123 pytest')).includes('CANARY'),
    false,
  )
})

test('deterministicUuid and tool helpers behave deterministically', () => {
  const id1 = deterministicUuid('tool', 'ses_1:call_1')
  const id2 = deterministicUuid('tool', 'ses_1:call_1')
  const id3 = deterministicUuid('shell', 'ses_1:call_1')
  assert.equal(id1, id2)
  assert.notEqual(id1, id3)
  assert.equal(z.uuidv4().safeParse(id1).success, true)

  assert.equal(extractCommandFromToolInput('bash', { command: 'pytest' }), 'pytest')
  assert.equal(extractCommandFromToolInput('read', { filePath: 'a.ts' }), undefined)
  assert.equal(isSuccessfulToolResult('completed', { metadata: { exit: 0 } }), true)
  assert.equal(isSuccessfulToolResult('completed', { metadata: { exit: 1 } }), false)
  assert.equal(isSuccessfulToolResult('error', undefined), false)
})

test('query extraction, alias expansion, and reference formatting respect bounds and filters', () => {
  const text = extractUserObjectiveText([
    { role: 'user', content: [{ type: 'text', text: 'Old question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: `${NOVERA_REF_OPEN}\nignored\n${NOVERA_REF_CLOSE}` },
        { type: 'text', text: 'Tes paket dan arsitektur ringkas?' },
      ],
    },
  ])
  assert.equal(text, 'Tes paket dan arsitektur ringkas?')

  const terms = buildSearchTerms(text)
  assert.equal(terms.includes('runner'), true)
  assert.equal(terms.includes('manager'), true)
  assert.equal(terms.length <= 12, true)

  const archTerms = buildSearchTerms('Arsitektur ringkas')
  assert.equal(archTerms.includes('architecture'), true)
  assert.equal(archTerms.includes('concise'), true)

  const block = formatReferenceBlock([
    { scopeKind: 'project', kind: 'fact', body: 'runner: pytest' },
    { scopeKind: 'project', kind: 'fact', body: 'runner: pytest' },
    { scopeKind: 'project', kind: 'note', body: 'Bearer sk_live_CANARY_SECRET_999' },
  ], 1600)
  assert.ok(block)
  assert.equal(block.startsWith(NOVERA_REF_OPEN), true)
  assert.equal(block.endsWith(NOVERA_REF_CLOSE), true)
  assert.equal(block.includes('CANARY'), false)
  assert.equal(block.split('runner: pytest').length - 1, 1)
  assert.equal(block.length <= 1600, true)
})
