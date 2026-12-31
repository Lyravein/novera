import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../../dist/claims/state-machine.js')
const {
  CLAIM_STATUSES,
  CLAIM_TRANSITION_TABLE,
  canTransitionClaim,
  assertTransition,
  isAdmissibleClaimStatus,
  EPISTEMIC_CLASSES,
  legacyOriginFromEpistemic,
  epistemicFromLegacyOrigin,
} = mod

test('statuses and epistemic classes are exported', () => {
  assert.deepEqual(CLAIM_STATUSES, [
    'candidate', 'active', 'suspect', 'conflicted',
    'quarantined', 'invalidated', 'retired', 'archived',
  ])
  assert.deepEqual(EPISTEMIC_CLASSES, [
    'verified_observation', 'user_asserted', 'agent_inferred', 'imported', 'derived',
  ])
})

test('only active is admissible', () => {
  for (const status of CLAIM_STATUSES) {
    assert.equal(isAdmissibleClaimStatus(status), status === 'active')
  }
  assert.equal(isAdmissibleClaimStatus('nope'), false)
})

test('table has required fields on every rule', () => {
  const actors = new Set(['user', 'system', 'validator', 'maintenance'])
  const admissionBehaviors = new Set(['eligible', 'suppressed', 'conflict_notice', 'excluded'])
  const purgeBehaviors = new Set(['hard_delete', 'tombstone_and_delete'])
  const required = [
    'from', 'to', 'actor', 'trigger', 'requiredEvidence',
    'admissionBehavior', 'rollbackPath', 'purgeBehavior',
  ]
  assert.ok(Array.isArray(CLAIM_TRANSITION_TABLE))
  assert.equal(CLAIM_TRANSITION_TABLE.length, 14)
  const expectedAdmission = new Map([
    ['candidate:active:user:explicit_confirmation', 'eligible'],
    ['candidate:archived:maintenance:stale_candidate', 'excluded'],
    ['suspect:active:validator:reverified_match', 'eligible'],
    ['suspect:invalidated:validator:source_invalidated', 'excluded'],
    ['active:suspect:validator:fingerprint_drift', 'suppressed'],
    ['active:invalidated:validator:source_invalidated', 'excluded'],
    ['active:conflicted:system:typed_key_contradiction', 'conflict_notice'],
    ['active:retired:user:user_retire', 'excluded'],
    ['conflicted:active:user:resolve_keep_user', 'eligible'],
    ['conflicted:quarantined:system:unresolved_conflict', 'suppressed'],
    ['quarantined:active:user:release_quarantine', 'eligible'],
    ['quarantined:invalidated:validator:source_invalidated', 'excluded'],
    ['invalidated:retired:maintenance:retention_expired', 'excluded'],
    ['retired:archived:maintenance:archive_aged', 'excluded'],
  ])
  const expectedPurge = new Map([
    ['candidate:active:user:explicit_confirmation', 'tombstone_and_delete'],
    ['candidate:archived:maintenance:stale_candidate', 'hard_delete'],
    ['suspect:active:validator:reverified_match', 'tombstone_and_delete'],
    ['suspect:invalidated:validator:source_invalidated', 'tombstone_and_delete'],
    ['active:suspect:validator:fingerprint_drift', 'tombstone_and_delete'],
    ['active:invalidated:validator:source_invalidated', 'tombstone_and_delete'],
    ['active:conflicted:system:typed_key_contradiction', 'tombstone_and_delete'],
    ['active:retired:user:user_retire', 'tombstone_and_delete'],
    ['conflicted:active:user:resolve_keep_user', 'tombstone_and_delete'],
    ['conflicted:quarantined:system:unresolved_conflict', 'tombstone_and_delete'],
    ['quarantined:active:user:release_quarantine', 'tombstone_and_delete'],
    ['quarantined:invalidated:validator:source_invalidated', 'tombstone_and_delete'],
    ['invalidated:retired:maintenance:retention_expired', 'tombstone_and_delete'],
    ['retired:archived:maintenance:archive_aged', 'tombstone_and_delete'],
  ])
  const seen = new Set()
  for (const rule of CLAIM_TRANSITION_TABLE) {
    for (const field of required) {
      assert.ok(rule[field] !== undefined && rule[field] !== '', `missing ${field}`)
    }
    assert.ok(CLAIM_STATUSES.includes(rule.from))
    assert.ok(CLAIM_STATUSES.includes(rule.to))
    assert.ok(actors.has(rule.actor))
    assert.ok(admissionBehaviors.has(rule.admissionBehavior))
    assert.ok(purgeBehaviors.has(rule.purgeBehavior))
    const key = `${rule.from}:${rule.to}:${rule.actor}:${rule.trigger}`
    seen.add(key)
    assert.equal(rule.admissionBehavior, expectedAdmission.get(key), `admissionBehavior for ${key}`)
    assert.equal(rule.purgeBehavior, expectedPurge.get(key), `purgeBehavior for ${key}`)
    assert.equal(rule.admissionBehavior === 'eligible', rule.to === 'active')
    if (rule.to === 'conflicted') {
      assert.equal(rule.admissionBehavior, 'conflict_notice', `conflicted target must not be injectable: ${key}`)
    }
  }
  assert.equal(seen.size, 14)
})

test('required transitions resolve to their rules', () => {
  const cases = [
    ['active', 'suspect', 'validator', 'fingerprint_drift'],
    ['suspect', 'active', 'validator', 'reverified_match'],
    ['active', 'conflicted', 'system', 'typed_key_contradiction'],
    ['conflicted', 'active', 'user', 'resolve_keep_user'],
  ]
  for (const [from, to, actor, trigger] of cases) {
    const rule = canTransitionClaim(from, to, actor, trigger)
    assert.ok(rule, `expected rule for ${from}->${to} ${trigger}`)
    assert.equal(rule.from, from)
    assert.equal(rule.to, to)
    assert.equal(rule.actor, actor)
    assert.equal(rule.trigger, trigger)
  }
})

test('blocked transitions are undefined and throw on assert', () => {
  assert.equal(canTransitionClaim('archived', 'active', 'system', 'auto_promote'), undefined)
  assert.equal(canTransitionClaim('candidate', 'active', 'system', 'auto_promote'), undefined)
  assert.equal(canTransitionClaim('active', 'suspect', 'user', 'fingerprint_drift'), undefined)
  assert.equal(canTransitionClaim('active', 'retired', 'validator', 'user_retire'), undefined)
  assert.equal(canTransitionClaim('archived', 'active', 'user', 'auto_promote'), undefined)
  assert.throws(() => assertTransition('archived', 'active', 'system', 'auto_promote'))
  assert.doesNotThrow(() => assertTransition('active', 'suspect', 'validator', 'fingerprint_drift'))
})

test('legacy origin mappings', () => {
  assert.equal(legacyOriginFromEpistemic('user_asserted'), 'explicit-user')
  assert.equal(legacyOriginFromEpistemic('verified_observation'), 'verified-project')
  assert.equal(legacyOriginFromEpistemic('agent_inferred'), undefined)
  assert.equal(legacyOriginFromEpistemic('imported'), undefined)
  assert.equal(legacyOriginFromEpistemic('derived'), undefined)
  assert.equal(legacyOriginFromEpistemic('constructor'), undefined)
  assert.equal(epistemicFromLegacyOrigin('explicit-user'), 'user_asserted')
  assert.equal(epistemicFromLegacyOrigin('verified-project'), 'verified_observation')
  assert.equal(epistemicFromLegacyOrigin('agent-inferred'), undefined)
  assert.equal(epistemicFromLegacyOrigin('imported'), undefined)
  assert.equal(epistemicFromLegacyOrigin('derived'), undefined)
  for (const invalidOrigin of ['constructor', 'toString', 'valueOf', '__proto__', 'unknown', '']) {
    assert.equal(epistemicFromLegacyOrigin(invalidOrigin), undefined, `${invalidOrigin} must not resolve`)
  }
  for (const epistemic of ['user_asserted', 'verified_observation']) {
    assert.equal(epistemicFromLegacyOrigin(legacyOriginFromEpistemic(epistemic)), epistemic)
  }
})
