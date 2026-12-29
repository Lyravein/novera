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
  assert.deepEqual(extractVerifiedProjectFacts('cat vitest.config.ts'), {})
  assert.deepEqual(extractVerifiedProjectFacts('grep -E "vitest|jest" src'), {})
  assert.deepEqual(extractVerifiedProjectFacts("cat <<'EOF'\npytest\nEOF"), {})
  assert.deepEqual(extractVerifiedProjectFacts('pytest --version'), {})
  assert.deepEqual(extractVerifiedProjectFacts('vitest && pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --yes vitest run'), { runner: 'vitest' })
  assert.deepEqual(extractVerifiedProjectFacts('pnpm --filter app exec jest --ci'), { manager: 'pnpm', runner: 'jest' })
  assert.deepEqual(extractVerifiedProjectFacts('python3 -m pytest tests/'), { runner: 'pytest' })
  assert.deepEqual(extractVerifiedProjectFacts('npm install vitest'), { manager: 'npm' })
  assert.deepEqual(extractVerifiedProjectFacts('ls -la'), {})
  assert.deepEqual(extractVerifiedProjectFacts(''), {})
  assert.deepEqual(extractVerifiedProjectFacts('true || npx --yes vitest run'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --yes vitest run || true'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 -c "pass" -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('cat <<123\nvitest\n123'), {})
  assert.deepEqual(extractVerifiedProjectFacts('cat <<\\EOF\npytest\nEOF'), {})
  assert.equal(
    JSON.stringify(extractVerifiedProjectFacts('API_KEY=CANARY_SECRET_123 pytest')).includes('CANARY'),
    false,
  )
})

test('ambiguous command boundaries and wrapper option arity never teach runner facts', () => {
  assert.deepEqual(extractVerifiedProjectFacts('false && npx --yes vitest run'), {})
  assert.deepEqual(extractVerifiedProjectFacts('true && python3 -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --version vitest run'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --help vitest run'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --unknown-flag vitest run'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 -V -m pytest'), {})
  for (const command of ['python3 -VV -m pytest', 'python3 --help-all -m pytest', 'python3 -Icpass -m pytest',
    'python3 -m /tmp/pytest', 'python3 -Imtimeit -m pytest']) {
    assert.deepEqual(extractVerifiedProjectFacts(command), {}, command)
  }
  assert.deepEqual(extractVerifiedProjectFacts('python3 -IB -Wignore -Xdev -m pytest -q'), { runner: 'pytest' })
  assert.deepEqual(extractVerifiedProjectFacts('python3 --version -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 --help -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 -h -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 script.py -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('python3 -c "pass" -m pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('uv run --with pytest python -c pass'), {})
  assert.deepEqual(extractVerifiedProjectFacts('uv --help run pytest'), {})
  assert.deepEqual(extractVerifiedProjectFacts('uv run --with=pytest python -c pass'), {})
  assert.deepEqual(extractVerifiedProjectFacts('bash -c "npx vitest run"'), {})
  assert.deepEqual(extractVerifiedProjectFacts('echo "python3 -m pytest"'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx vitest run & echo ok'), {})
  assert.deepEqual(extractVerifiedProjectFacts('cat <<\'EOF\'\nnpx vitest run\nEOF'), {})
  assert.deepEqual(extractVerifiedProjectFacts('npx --package pytest vitest run'), { runner: 'vitest' })
  assert.deepEqual(extractVerifiedProjectFacts('uv run --with pytest pytest -q'), { manager: 'uv', runner: 'pytest' })
  assert.deepEqual(
    extractVerifiedProjectFacts('python3 -I -W ignore -X dev -m pytest tests/'),
    { runner: 'pytest' },
  )
})

test('listing, collection-only and misplaced node flags never teach runner facts', () => {
  for (const command of [
    'pytest --collect-only',
    'pytest -q --collect-only tests/',
    'pytest --co',
    'python3 -m pytest --collect-only tests/',
    'npx --yes vitest list',
    'vitest list --json',
    'pnpm exec vitest list',
    'uv run pytest --collect-only',
    'pytest tests/ --collect-only',
    'pytest -q tests/ --co',
    'jest --listTests',
    'jest --list-tests',
    'jest --showConfig',
    'jest --show-config',
    'jest --debug',
    'jest --clearCache',
    'jest --clear-cache',
    'npx jest src --listTests',
    'jest src --listTests --json',
    'jest --config jest.config.js src --listTests',
    'jest --cache --listTests',
    'jest --cache --list-tests',
    'jest --cache=true --listTests',
    'jest --cacheDirectory /tmp --listTests',
    'npx jest --cache --list-tests',
    'pnpm exec jest --showConfig',
    'pytest --fixtures',
    'pytest -q --fixtures tests/',
    'pytest --funcargs',
    'pytest --cache-show',
    'pytest --setup-plan',
    'pytest --setup-only',
    'python3 -m pytest --setup-plan tests/',
    'vitest --cache list',
    'vitest --run --list src',
    'go test -list . -v',
    'cargo test --no-run',
    'node app.js --test',
    'node script.js --test tests/',
    'node -e "pass" --test',
  ]) {
    assert.deepEqual(extractVerifiedProjectFacts(command), {}, command)
  }
  for (const [command, runner] of [
    ['pytest tests/', 'pytest'],
    ['pytest -q --maxfail=1 tests/', 'pytest'],
    ['pytest --cache-clear', 'pytest'],
    ['npx --yes vitest run', 'vitest'],
    ['vitest run tests/', 'vitest'],
    ['vitest run list', 'vitest'],
    ['vitest ./tests/list', 'vitest'],
    ['pnpm exec jest --ci', 'jest'],
    ['jest src', 'jest'],
    ['jest --cache tests', 'jest'],
    ['cargo test', 'cargo-test'],
    ['go test ./...', 'go-test'],
    ['node --test tests/', 'node-test'],
    ['node --test', 'node-test'],
    ['node --test app.js', 'node-test'],
    ['node --require ./setup.js --test tests/', 'node-test'],
  ]) {
    assert.equal(extractVerifiedProjectFacts(command).runner, runner, command)
  }
})

test('manager recognition stays separate from verified installation commands', () => {
  for (const command of [
    'uv pip list',
    'uv pip freeze',
    'pnpm install --help',
    'pnpm install --version',
    'pnpm install --dry-run',
    'pnpm install --unknown-option',
    'npm install --help',
    'bun add --dry-run',
  ]) {
    assert.deepEqual(extractVerifiedProjectFacts(command), {}, command)
  }
  assert.deepEqual(extractVerifiedProjectFacts('pnpm --filter lib build'), { manager: 'pnpm' })
  assert.deepEqual(extractVerifiedProjectFacts('pnpm --filter lib install'), { manager: 'pnpm' })
  assert.deepEqual(extractVerifiedProjectFacts('uv pip install pytest'), { manager: 'uv' })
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

test('incomplete here documents never count as verified commands', () => {
  assert.deepEqual(extractVerifiedProjectFacts('pytest <<END\nnot closed'), {})
  assert.deepEqual(extractVerifiedProjectFacts('vitest run <<123 <<SECOND\n123\ntext'), {})
  assert.deepEqual(extractVerifiedProjectFacts('pytest <<END\nvitest\nEND'), { runner: 'pytest' })
})
