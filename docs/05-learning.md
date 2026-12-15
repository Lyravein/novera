# Adaptive learning and skill evolution

[Session index](START-HERE.md) · Full automatic learning by default. The user can inspect, correct, disable or roll back results.

## Reflection loop

Group signals by task. Trigger on meaningful corrections, repeated failures, successful recovery, complex work and novel solutions. Skip simple requests. Batch nearby events and exclude Novera's own reflections. Persist bounded job state so interrupted maintenance resumes on later activity without a separate service.

Record situation, attempted approach, observed failure, successful alternative, applicability, verification and source references. Do not assume an execution success or model assertion establishes task success. Require tests, explicit user feedback or independent successful reuse. Distinguish accidental failure, stale knowledge and context-specific rules before changing confidence.

Example: a build failure produces an episode. A repeatedly verified fix becomes a procedure. When dependency versions change, restrict the procedure to its valid versions and evaluate alternatives.

## Learned skill lifecycle

1. Candidate: repeated verified multi-step workflow. Three independent tasks is a starting hypothesis, not a validated threshold.
2. Compare intent, prerequisites, steps and ID against installed and learned skills. Revise an owned match instead of duplicating it.
3. Draft `SKILL.md` with unique `novera-…` path ID, English name and description, trigger, prerequisites, workflow, exceptions and verification. Keep unpublished drafts outside discovery directories.
4. Validate format, provenance, scope, positive and negative examples. Generated guidance must not add executable scripts or elevate permissions. Hiding a skill from suggestions is not access control.
5. Register only eligible active versions. Keep content, version, evidence, diff and evaluation history. Roll back on verified regression; disable if no known good version exists.
6. For manual skills including optional Graphify, store companion guidance keyed by original ID, scope and version fingerprint. Revalidate after an update; suspend when missing. Never overwrite originals.

Automatic mode promotes validated changes. Semi-automatic asks before promotion. Manual mode acts only on request.

## Evidence of improvement

Track relevant retrieval, verified reuse, recurring mistakes, correction frequency, recovery, preference alignment, skill effectiveness and regressions, added tokens and cost. Compare similar tasks by model, difficulty and time period against a baseline without Novera. Display sample size and unknown outcomes. More memories or fewer user replies alone do not prove improvement.

## Stage 3 adaptive learning (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented in [episodes.ts](../src/learning/episodes.ts), [reflection.ts](../src/learning/reflection.ts), [retention.ts](../src/learning/retention.ts), [proactive.ts](../src/retrieval/proactive.ts), [selector.ts](../src/inference/selector.ts), and [learning-store.ts](../src/storage/learning-store.ts):

- **Sanitized episode capture & bounded reflection:** Observes verified command failures and recoveries into normalized categories, enqueues deduplicated `learning_jobs` with `scope_generation` checks, and prevents retries from fabricating extra task evidence.
- **Promotion, quarantine, and invalidation:** Promotes procedures from `candidate` to `active` across distinct verified tasks, quarantines conflicting equal-evidence procedures, and invalidates procedures on repeated failures so they stop surfacing.
- **Retention & proactive assistance:** Surfaces at most one deduplicated proactive suggestion or conflict notice per task inside `<novera-reference untrusted="true">`, and supports retention sweeps (30d candidate archive, 90d episode purge, 30d completed checkpoint purge).
- **Verified in `npm test`:** `learning.test.js` (unit tests), PTY `/novera settings` in `tests/health/run.py`, and `tests/integration/live-stage3.py` all passed.

## Stage 4 learned skill lifecycle (2026-12-15)

**PASS - 2026-12-15, CachyOS x64, OpenCode 2.5.1.** Implemented in [validator.ts](../src/skills/validator.ts), [publisher.ts](../src/skills/publisher.ts), [companions.ts](../src/skills/companions.ts), [skills.ts](../src/adapters/opencode/skills.ts), and [skill-store.ts](../src/storage/skill-store.ts):

- **Validation, staging, and duplicate rejection:** Requires `novera-*` IDs, positive/negative examples, verification steps, and secret/permission-escalation checks, rejecting duplicates against installed manual skills and existing learned skills. Drafts stay under `skills/staging/` in `semi-automatic`/`manual` modes until promoted.
- **Atomic publication, versioning, and regression recovery:** Publishes active skills atomically (`0700`/`0600`) to `skills/learned/`, wires them via `ctx.skill.transform`/`ctx.skill.reload`, retains active plus 5 previous versions, rolls back to the prior good version on regression, and disables + unpublishes the skill if no good version remains.
- **Manual-skill companions:** Stores companion guidance keyed by manual skill ID and SHA-256 content fingerprint without editing the original skill, moving to `needs_revalidation` on manual skill edits and `suspended` when removed.
- **Verified in `npm test`:** `skills.test.js` (unit tests), PTY `/novera skills` in `tests/health/run.py`, and `tests/integration/live-stage4.py` all passed.
