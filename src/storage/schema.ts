export const V1_MIGRATIONS_SQL = `CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT`

export const MEMORY_SCHEMA_V2 = `
CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL,
  PRIMARY KEY(scope,source)) STRICT;
CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
  revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
  UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER,
  PRIMARY KEY(scope,source,memory),
  FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
  FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
CREATE VIRTUAL TABLE memory_fts USING fts5(body);
CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
  INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
  DELETE FROM memory_fts WHERE rowid=old.id; END;
CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
  DELETE FROM memory_fts WHERE rowid=old.id; END;`

export const PRIVATE_SCHEMA_V3 = `
CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
  canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(host_project_id, canonical_root, directory)) STRICT;
CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
  origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, fact)) STRICT;
CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
  destination TEXT NOT NULL, data_classes TEXT NOT NULL,
  historical INTEGER NOT NULL CHECK(historical IN (0,1)),
  created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);`

export const CONTINUITY_SCHEMA_V4 = `
CREATE TABLE checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  worktree TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','interrupted','compacted','completed')),
  goal TEXT NOT NULL, current_state TEXT NOT NULL, completed_work TEXT NOT NULL,
  decisions TEXT NOT NULL, blockers TEXT NOT NULL, open_tasks TEXT NOT NULL,
  next_steps TEXT NOT NULL, memory_refs TEXT NOT NULL, model_id TEXT,
  resumed INTEGER NOT NULL DEFAULT 0 CHECK(resumed IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, session_id)) STRICT;
CREATE INDEX checkpoints_scope_worktree ON checkpoints(scope, worktree, status, updated_at);
CREATE TABLE import_cursors(scope TEXT PRIMARY KEY, worktree TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('recent','fresh','all')),
  window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, next_cursor TEXT,
  status TEXT NOT NULL CHECK(status IN ('idle','running','paused','completed')),
  processed_sessions INTEGER NOT NULL DEFAULT 0,
  skipped_sessions INTEGER NOT NULL DEFAULT 0,
  imported_facts INTEGER NOT NULL DEFAULT 0,
  last_session_id TEXT, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE import_seen_sessions(scope TEXT NOT NULL, session_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('processed','skipped')),
  processed_at INTEGER NOT NULL, PRIMARY KEY(scope, session_id)) STRICT;`

export const LEARNING_SCHEMA_V5 = `
CREATE TABLE learning_settings(scope TEXT PRIMARY KEY,
  inference_mode TEXT NOT NULL CHECK(inference_mode IN ('auto','custom','local','offline')),
  custom_model TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  local_only_disclosure INTEGER NOT NULL DEFAULT 0 CHECK(local_only_disclosure IN (0,1)),
  updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE episodes(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  worktree TEXT NOT NULL, task_key TEXT NOT NULL, source TEXT NOT NULL,
  category TEXT NOT NULL, situation TEXT NOT NULL, attempted TEXT NOT NULL,
  failure_kind TEXT, recovery TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('failed','recovered','succeeded')),
  verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, source)) STRICT;
CREATE INDEX episodes_scope_task ON episodes(scope, task_key, created_at);
CREATE TABLE procedures(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
  guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL, applicability TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('candidate','active','quarantined','invalidated','archived')),
  confidence REAL NOT NULL CHECK(confidence >= 0.0 AND confidence <= 1.0),
  verified_tasks INTEGER NOT NULL DEFAULT 0,
  reuse_successes INTEGER NOT NULL DEFAULT 0,
  reuse_failures INTEGER NOT NULL DEFAULT 0,
  last_verified_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, key)) STRICT;
CREATE INDEX procedures_scope_status ON procedures(scope, status, updated_at);
CREATE TABLE procedure_evidence(scope TEXT NOT NULL, procedure_id TEXT NOT NULL,
  source TEXT NOT NULL, task_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('verified','failed')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(scope, procedure_id, source),
  FOREIGN KEY(procedure_id) REFERENCES procedures(id) ON DELETE CASCADE) STRICT;
CREATE TABLE learning_jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  work_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reflect','retention')),
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','leased','deferred','completed','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_owner TEXT, lease_expires_at INTEGER,
  scope_generation INTEGER NOT NULL DEFAULT 0, last_error_code TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, work_key)) STRICT;
CREATE INDEX learning_jobs_claim ON learning_jobs(scope, status, lease_expires_at, created_at);
CREATE TABLE proactive_notices(scope TEXT NOT NULL, task_key TEXT NOT NULL,
  notice_key TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(scope, task_key, notice_key)) STRICT;`

export const SKILL_SCHEMA_V6 = `
CREATE TABLE skill_settings(scope TEXT PRIMARY KEY,
  evolution_mode TEXT NOT NULL CHECK(evolution_mode IN ('automatic','semi-automatic','manual')),
  updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE skills(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  skill_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','active','disabled','archived')),
  active_version INTEGER, source_procedure_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, skill_id)) STRICT;
CREATE INDEX skills_scope_status ON skills(scope, status, updated_at);
CREATE TABLE skill_versions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
  content TEXT NOT NULL, content_hash TEXT NOT NULL,
  trigger_text TEXT NOT NULL, prerequisites TEXT NOT NULL,
  workflow TEXT NOT NULL, exceptions TEXT NOT NULL, verification TEXT NOT NULL,
  positive_examples TEXT NOT NULL, negative_examples TEXT NOT NULL,
  evidence_refs TEXT NOT NULL, diff_summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','active','superseded','rolled_back','disabled')),
  created_at INTEGER NOT NULL,
  UNIQUE(scope, skill_row_id, version),
  FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
CREATE TABLE skill_evaluations(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
  source TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('passed','regressed')),
  note TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(scope, skill_row_id, version, source),
  FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
CREATE TABLE skill_companions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  target_skill_id TEXT NOT NULL, target_fingerprint TEXT NOT NULL,
  guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','needs_revalidation','suspended')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(scope, target_skill_id)) STRICT;`

export const METRICS_SCHEMA_V7 = `
CREATE TABLE retrieval_metrics(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
  day_bucket TEXT NOT NULL, latency_ms INTEGER NOT NULL,
  injected INTEGER NOT NULL CHECK(injected IN (0,1)),
  skipped_slow INTEGER NOT NULL DEFAULT 0 CHECK(skipped_slow IN (0,1)),
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  has_handoff INTEGER NOT NULL DEFAULT 0 CHECK(has_handoff IN (0,1)),
  has_suggestion INTEGER NOT NULL DEFAULT 0 CHECK(has_suggestion IN (0,1)),
  has_graphify INTEGER NOT NULL DEFAULT 0 CHECK(has_graphify IN (0,1)),
  created_at INTEGER NOT NULL) STRICT;
CREATE INDEX retrieval_metrics_scope_day ON retrieval_metrics(scope, day_bucket, created_at);`

export const META_AND_LEASES_SCHEMA_V8 = `
CREATE TABLE novera_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE scheduler_leases(scope TEXT PRIMARY KEY, owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
INSERT OR IGNORE INTO skill_settings(scope, evolution_mode, updated_at)
  SELECT id, 'automatic', unixepoch() * 1000 FROM projects;
INSERT OR IGNORE INTO skill_settings(scope, evolution_mode, updated_at)
  SELECT DISTINCT scope, 'automatic', unixepoch() * 1000 FROM skills;`

export const PURGE_SCHEMA_V9 = `
CREATE TABLE restore_exclusions(
  scope TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  fact TEXT,
  purged_at INTEGER NOT NULL,
  PRIMARY KEY(scope, content_sha256)
) STRICT;`

export const ADMISSION_SCHEMA_V10 = `
CREATE TABLE admission_events(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, session_hash TEXT NOT NULL, turn_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('first_turn','new_user_turn','post_compaction','scope_shift','budget_shift','hard_invalidation','reused')),
  outcome TEXT NOT NULL CHECK(outcome IN ('injected','abstained','reused','skipped_slow','error')),
  abstain_reason TEXT CHECK(abstain_reason IN ('no_candidates','below_threshold','duplicate_of_context','already_known','gate_blocked',
    'budget_too_small','conflicted_only','scope_unknown','user_disabled','holdout','no_intent','disabled_by_policy')),
  query_term_count INTEGER NOT NULL, candidate_count INTEGER NOT NULL, selected_count INTEGER NOT NULL,
  estimated_tokens INTEGER NOT NULL, budget_tokens INTEGER NOT NULL, latency_ms INTEGER NOT NULL,
  injection_position TEXT NOT NULL CHECK(injection_position IN ('system','user_tail')), created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX admission_events_scope_created ON admission_events(scope, created_at DESC, id DESC);
CREATE TABLE admission_items(
  event_id TEXT NOT NULL, source_scope TEXT NOT NULL, opaque_id TEXT NOT NULL,
  surface TEXT NOT NULL CHECK(surface IN ('memory','checkpoint','proactive','companion','graphify')),
  decision TEXT NOT NULL CHECK(decision IN ('injected','filtered_threshold','filtered_coverage','filtered_budget',
    'filtered_grant','filtered_duplicate','filtered_revision')),
  score REAL, rank_pos INTEGER,
  PRIMARY KEY(event_id, surface, opaque_id),
  FOREIGN KEY(event_id) REFERENCES admission_events(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX admission_items_source ON admission_items(source_scope, opaque_id);`

const MEMORY_META_V11_COLUMNS = `scope TEXT NOT NULL, fact TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note','intention','pending_correction')),
  epistemic_class TEXT NOT NULL CHECK(epistemic_class IN ('verified_observation','user_asserted','agent_inferred','imported','derived')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, fact)`

const MEMORY_META_V11_TABLE = `CREATE TABLE memory_meta(${MEMORY_META_V11_COLUMNS}) STRICT`

const MEMORY_CLAIMS_V11_COLUMNS = `scope TEXT NOT NULL, fact TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('candidate','active','suspect','conflicted','quarantined','invalidated','retired','archived')),
  epistemic_class TEXT NOT NULL CHECK(epistemic_class IN ('verified_observation','user_asserted','agent_inferred','imported','derived')),
  typed_key TEXT, supersedes_id TEXT, user_override INTEGER NOT NULL DEFAULT 0 CHECK(user_override IN (0,1)),
  fingerprint TEXT, recorded_at INTEGER NOT NULL, valid_until INTEGER, last_verified_at INTEGER,
  PRIMARY KEY(scope, fact)`

// Single V11 migration. Memories, evidence, memory_fts and their triggers are
// never rebuilt; only memory_meta is recreated and checkpoints are extended.
export const CLAIMS_AND_CARDS_SCHEMA_V11 = `
CREATE TABLE memory_claims(${MEMORY_CLAIMS_V11_COLUMNS}) STRICT;
CREATE INDEX memory_claims_typed_key ON memory_claims(scope, typed_key, status);
CREATE TABLE memory_meta_new(${MEMORY_META_V11_COLUMNS}) STRICT;
INSERT INTO memory_meta_new(scope, fact, kind, epistemic_class, created_at, updated_at)
  SELECT scope, fact, kind, CASE origin WHEN 'explicit-user' THEN 'user_asserted' ELSE 'verified_observation' END, created_at, updated_at
  FROM memory_meta;
DROP TABLE memory_meta;
ALTER TABLE memory_meta_new RENAME TO memory_meta;
-- Migration bookkeeping only: updated_at stays 0 so backfilled metadata is not
-- mistaken for a manual edit. Manual edits set a nonzero updated_at in place.
INSERT OR IGNORE INTO memory_meta(scope, fact, kind, epistemic_class, created_at, updated_at)
  SELECT scope, fact, 'fact', 'verified_observation', 0, 0
  FROM memories WHERE active=1;
INSERT INTO memory_claims(scope, fact, status, epistemic_class, typed_key, user_override, recorded_at, last_verified_at)
  SELECT m.scope, m.fact,
    CASE WHEN mm.epistemic_class='user_asserted' THEN 'active' ELSE 'suspect' END,
    CASE WHEN mm.epistemic_class='user_asserted' THEN 'user_asserted' ELSE 'verified_observation' END,
    CASE WHEN m.fact IN ('runner','manager') THEN 'claim:' || m.fact ELSE NULL END,
    0, COALESCE(mm.created_at, unixepoch() * 1000),
    CASE WHEN mm.epistemic_class='user_asserted' THEN NULL ELSE COALESCE(mm.updated_at, unixepoch() * 1000) END
  FROM memories m
  JOIN memory_meta mm ON mm.scope=m.scope AND mm.fact=m.fact
  WHERE m.active=1;
ALTER TABLE checkpoints ADD COLUMN topic_terms TEXT NOT NULL DEFAULT '[]';
ALTER TABLE checkpoints ADD COLUMN expires_at INTEGER;
ALTER TABLE checkpoints ADD COLUMN card_kind TEXT NOT NULL DEFAULT 'checkpoint' CHECK(card_kind IN ('checkpoint','session_card'));
CREATE VIRTUAL TABLE checkpoints_fts USING fts5(goal, current_state, decisions, topic_terms);
CREATE TRIGGER cp_fts_ai AFTER INSERT ON checkpoints BEGIN
  INSERT INTO checkpoints_fts(rowid, goal, current_state, decisions, topic_terms)
  VALUES(new.rowid, new.goal, new.current_state, new.decisions, new.topic_terms); END;
CREATE TRIGGER cp_fts_au AFTER UPDATE ON checkpoints BEGIN
  DELETE FROM checkpoints_fts WHERE rowid=old.rowid;
  INSERT INTO checkpoints_fts(rowid, goal, current_state, decisions, topic_terms)
  VALUES(new.rowid, new.goal, new.current_state, new.decisions, new.topic_terms); END;
CREATE TRIGGER cp_fts_ad AFTER DELETE ON checkpoints BEGIN
  DELETE FROM checkpoints_fts WHERE rowid=old.rowid; END;
INSERT INTO checkpoints_fts(rowid, goal, current_state, decisions, topic_terms)
  SELECT rowid, goal, current_state, decisions, topic_terms FROM checkpoints;`

export const MIGRATIONS = [
  V1_MIGRATIONS_SQL,
  MEMORY_SCHEMA_V2,
  PRIVATE_SCHEMA_V3,
  CONTINUITY_SCHEMA_V4,
  LEARNING_SCHEMA_V5,
  SKILL_SCHEMA_V6,
  METRICS_SCHEMA_V7,
  META_AND_LEASES_SCHEMA_V8,
  PURGE_SCHEMA_V9,
  ADMISSION_SCHEMA_V10,
  CLAIMS_AND_CARDS_SCHEMA_V11,
] as const

export const V2_SCHEMA_OBJECTS = [
  'observations',
  'memories',
  'evidence',
  'memory_fts',
  'exclusions',
  'generations',
  'pending',
  'current_fact',
  'index_active',
  'deindex_old',
  'deindex_deleted',
] as const

export const V3_SCHEMA_OBJECTS = [
  ...V2_SCHEMA_OBJECTS,
  'projects',
  'memory_meta',
  'policy_revisions',
  'disclosure_grants',
  'grants_lookup',
] as const

export const V4_SCHEMA_OBJECTS = [
  ...V3_SCHEMA_OBJECTS,
  'checkpoints',
  'checkpoints_scope_worktree',
  'import_cursors',
  'import_seen_sessions',
] as const

export const V5_SCHEMA_OBJECTS = [
  ...V4_SCHEMA_OBJECTS,
  'learning_settings',
  'episodes',
  'episodes_scope_task',
  'procedures',
  'procedures_scope_status',
  'procedure_evidence',
  'learning_jobs',
  'learning_jobs_claim',
  'proactive_notices',
] as const

export const V6_SCHEMA_OBJECTS = [
  ...V5_SCHEMA_OBJECTS,
  'skill_settings',
  'skills',
  'skills_scope_status',
  'skill_versions',
  'skill_evaluations',
  'skill_companions',
] as const

export const V7_SCHEMA_OBJECTS = [
  ...V6_SCHEMA_OBJECTS,
  'retrieval_metrics',
  'retrieval_metrics_scope_day',
] as const

export const V8_SCHEMA_OBJECTS = [
  ...V7_SCHEMA_OBJECTS,
  'novera_meta',
  'scheduler_leases',
] as const

export const V9_SCHEMA_OBJECTS = [
  ...V8_SCHEMA_OBJECTS,
  'restore_exclusions',
] as const

export const V10_SCHEMA_OBJECTS = [
  ...V9_SCHEMA_OBJECTS,
  'admission_events',
  'admission_events_scope_created',
  'admission_items',
  'admission_items_source',
] as const

export const V11_SCHEMA_OBJECTS = [
  ...V10_SCHEMA_OBJECTS,
  'memory_claims',
  'memory_claims_typed_key',
  'checkpoints_fts',
  'cp_fts_ai',
  'cp_fts_au',
  'cp_fts_ad',
] as const

export const V11_COLUMN_CHECKS = {
  memory_meta: {
    required: ['scope', 'fact', 'kind', 'epistemic_class', 'created_at', 'updated_at'],
    forbidden: ['origin'],
    checks: [
      "check(kind in ('fact','preference','decision','procedure','note','intention','pending_correction'))",
      "check(epistemic_class in ('verified_observation','user_asserted','agent_inferred','imported','derived'))",
    ],
  },
  memory_claims: {
    required: [
      'scope', 'fact', 'status', 'epistemic_class', 'typed_key', 'supersedes_id',
      'user_override', 'fingerprint', 'recorded_at', 'valid_until', 'last_verified_at',
    ],
    checks: [
      "check(status in ('candidate','active','suspect','conflicted','quarantined','invalidated','retired','archived'))",
      "check(epistemic_class in ('verified_observation','user_asserted','agent_inferred','imported','derived'))",
      'check(user_override in (0,1))',
    ],
  },
  checkpoints: {
    required: ['topic_terms', 'expires_at', 'card_kind'],
    checks: ["check(card_kind in ('checkpoint','session_card'))"],
  },
} as const

export const V11_FROZEN_DDL = {
  memory_claims: `CREATE TABLE memory_claims(${MEMORY_CLAIMS_V11_COLUMNS}) STRICT`,
  memory_meta: MEMORY_META_V11_TABLE,
} as const
