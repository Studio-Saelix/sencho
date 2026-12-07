import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';

/**
 * Recovery tables and their versioned migration.
 *
 * The version lives in `system_state.recovery_schema_version`. A database
 * written by a newer build (a downgrade) is left untouched and reported as
 * `newer`, so recovery fails closed on this build instead of writing rows a
 * newer schema would misread. Sencho itself still boots.
 *
 * The `REFERENCES` clauses are enforced (the SQLite build behind better-sqlite3
 * turns foreign keys on). The stores still check the parents they insert, so a
 * caller gets a recovery error class instead of a raw constraint failure.
 *
 * Two invariants are enforced by the database rather than by callers:
 *   - a recovery point is immutable once its status leaves `pending`;
 *   - a point with a hold (deploy checkpoint, policy, mobility, drain, last
 *     known good, operator, restore intent) cannot be deleted.
 */
export const RECOVERY_SCHEMA_VERSION = 7;
export const RECOVERY_SCHEMA_STATE_KEY = 'recovery_schema_version';
/** Stable authority id for every storage and repository record this instance owns. */
export const RECOVERY_AUTHORITY_STATE_KEY = 'recovery_authority_id';
/**
 * The repository this node is currently writing points to. A replace moves it;
 * the previous repository row and its points stay, and stop counting toward
 * coverage because they are no longer active.
 */
export const RECOVERY_ACTIVE_REPOSITORY_STATE_KEY = 'recovery_active_repository_id';

/**
 * The restore-intent columns that exist in every version. A rebuild copies
 * exactly these, so a column added later needs either a default here or its own
 * migration step.
 */
export const RESTORE_INTENT_CARRIED_COLUMNS = [
  'id', 'operation_id', 'point_id', 'target_mode', 'target_volume', 'path_scope',
  'phase', 'files_restored', 'bytes_restored', 'verified', 'xattr_warnings',
  'actor', 'process_epoch', 'created_at', 'updated_at',
  // v4. The added-columns step puts it on an older table before the v3 rebuild
  // copies the rows, so it is carried like the original columns.
  'target_paths_json',
] as const;

/**
 * The live restore-intent row. `staged_overwrite` (schema v3) adds the staging
 * volume, the generation token the operator confirmed, the pre-restore point,
 * the fence state and the sanitized failure class. `swapped` is the commit
 * point, and it is part of the phase CHECK because a CHECK cannot be altered.
 */
function restoreIntentsSql(table: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES recovery_operations(id),
  point_id TEXT NOT NULL REFERENCES recovery_points(id),
  target_mode TEXT NOT NULL CHECK (target_mode IN ('new_volume','new_path','staged_overwrite')),
  target_volume TEXT NULL,
  path_scope TEXT NULL,
  phase TEXT NOT NULL CHECK (phase IN (
    'recorded','staging','staged_verified','fenced','protecting','materializing',
    'swapping','swapped','committed','rolled_back','completion_unknown'
  )),
  staging_volume TEXT NULL,
  expected_generation_token TEXT NULL,
  -- The stacks whose models declare the target volume, JSON array of names. A
  -- stack can declare it without a running container, and a deploy of that stack
  -- must still be refused while the fence is held.
  dependent_stacks_json TEXT NULL,
  -- v4: an overwrite of a host directory records where it lives in both
  -- namespaces ({ senchoPath, hostPath, aliases }), so reconciliation can prove
  -- the directory again before it touches it. target_volume then holds
  -- 'fs:<storage key>', which no Docker volume name can collide with.
  target_paths_json TEXT NULL,
  pre_restore_point_id TEXT NULL REFERENCES recovery_points(id),
  fence_state TEXT NOT NULL DEFAULT 'none' CHECK (fence_state IN ('none','held','released','release_failed')),
  outcome_class TEXT NULL,
  files_restored INTEGER NULL,
  bytes_restored INTEGER NULL,
  verified INTEGER NULL,
  xattr_warnings INTEGER NULL,
  actor TEXT NOT NULL,
  process_epoch TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (target_mode = 'new_path' OR target_volume IS NOT NULL)
);`;
}

const RESTORE_INTENT_INDEXES = `
-- One live restore per target volume: two intents for the same name cannot both
-- think they wrote it, and the loser is refused before it touches Docker.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_restore_target_live
  ON recovery_restore_intents(target_volume)
  WHERE target_volume IS NOT NULL AND phase NOT IN ('committed','rolled_back','completion_unknown');
CREATE INDEX IF NOT EXISTS idx_recovery_restore_intents_phase
  ON recovery_restore_intents(phase);
`;

/**
 * The operation columns every version carries. The v5 rebuild copies exactly
 * these, so a column added later needs either a default here or its own
 * migration step. `request_digest` is listed because the added-columns step puts
 * it on an older table before the rebuild copies the rows.
 */
export const OPERATION_CARRIED_COLUMNS = [
  'id', 'idempotency_key', 'kind', 'storage_id', 'point_id', 'actor', 'transport',
  'state', 'error_class', 'process_epoch', 'created_at', 'updated_at', 'completed_at', 'request_digest',
] as const;

/**
 * The live operation row. v5 adds `retention_prune` and v6 adds
 * `repository_check`; a CHECK cannot be altered, so the kind list is the one
 * field each rebuild exists for.
 */
function operationsSql(table: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('create_point','verify_point','restore','repository_init','retention_prune','repository_check')),
  storage_id TEXT NULL,
  point_id TEXT NULL,
  actor TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('local','node_proxy','pilot_tunnel')),
  state TEXT NOT NULL CHECK (state IN (
    'queued','running','succeeded','partial','failed','cancelled','completion_unknown'
  )),
  error_class TEXT NULL,
  process_epoch TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER NULL,
  request_digest TEXT NULL
);`;
}

const OPERATION_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_recovery_operations_state
  ON recovery_operations(state);
`;

/**
 * One guarded retention execution: the reviewed plan digest, the snapshots the
 * administrator approved, what was actually forgotten and whether a prune ran.
 * The operation row is the authority on the outcome; this row is the evidence a
 * person reads after a partial or interrupted run.
 */
export const MAINTENANCE_RUN_CARRIED_COLUMNS = [
  'id', 'operation_id', 'repository_id', 'plan_digest', 'plan_generated_at', 'policy_json',
  'expected_snapshots_json', 'forgotten_point_ids_json', 'remaining_point_ids_json',
  'forget_state', 'prune_state', 'prune_started_at', 'reclaimed_bytes', 'error_class',
  'created_at', 'updated_at',
] as const;

function maintenanceRunsSql(table: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES recovery_operations(id),
  repository_id TEXT NOT NULL REFERENCES recovery_repositories(id),
  plan_digest TEXT NOT NULL,
  plan_generated_at INTEGER NOT NULL,
  policy_json TEXT NOT NULL,
  expected_snapshots_json TEXT NOT NULL,
  forgotten_point_ids_json TEXT NOT NULL DEFAULT '[]',
  remaining_point_ids_json TEXT NOT NULL DEFAULT '[]',
  forget_state TEXT NOT NULL CHECK (forget_state IN ('pending','partial','complete')),
  prune_state TEXT NOT NULL CHECK (prune_state IN ('pending','succeeded','failed','skipped')),
  prune_started_at INTEGER NULL,
  reclaimed_bytes INTEGER NULL,
  error_class TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`;
}

/**
 * Append-only record that a point's snapshot was removed. The point row stays for
 * audit (a restore intent may name it), but its bytes are gone, so retention and
 * every read must refuse it as retired.
 */
const FORGOTTEN_POINTS_SQL = `
CREATE TABLE IF NOT EXISTS recovery_forgotten_points (
  point_id TEXT PRIMARY KEY REFERENCES recovery_points(id),
  snapshot_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  operation_id TEXT NOT NULL REFERENCES recovery_operations(id),
  forgotten_at INTEGER NOT NULL
);
`;

function pointHoldsSql(table: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  point_id TEXT NOT NULL REFERENCES recovery_points(id),
  holder_kind TEXT NOT NULL CHECK (holder_kind IN (
    'deploy_checkpoint','recovery_policy','mobility','drain','last_known_good','operator','restore_intent'
  )),
  holder_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (point_id, holder_kind, holder_ref)
);`;
}

/** Every table that is identical in every schema version this build writes. */
const RECOVERY_CORE_SQL = `
CREATE TABLE IF NOT EXISTS recovery_storage_identities (
  id TEXT PRIMARY KEY,
  authority_id TEXT NOT NULL,
  owner_node_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('named_volume','bind_root')),
  locator TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  generation_token TEXT NOT NULL,
  lineage_parent_id TEXT NULL REFERENCES recovery_storage_identities(id),
  state TEXT NOT NULL CHECK (state IN ('current','superseded')),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE (storage_key, generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_storage_current
  ON recovery_storage_identities(storage_key) WHERE state = 'current';

CREATE TABLE IF NOT EXISTS recovery_storage_dependents (
  storage_key TEXT NOT NULL,
  stack_name TEXT NOT NULL,
  service_name TEXT NOT NULL DEFAULT '',
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (storage_key, stack_name, service_name)
);
CREATE INDEX IF NOT EXISTS idx_recovery_dependents_stack
  ON recovery_storage_dependents(stack_name);

CREATE TABLE IF NOT EXISTS recovery_repositories (
  id TEXT PRIMARY KEY,
  authority_id TEXT NOT NULL,
  owner_node_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local_volume')),
  locator TEXT NOT NULL,
  repository_fingerprint TEXT NULL,
  failure_domain TEXT NOT NULL CHECK (failure_domain IN ('same_failure_domain','separate','unknown')),
  encrypted_secret TEXT NULL CHECK (encrypted_secret IS NULL OR encrypted_secret LIKE 'enc:%'),
  created_at INTEGER NOT NULL,
  UNIQUE (authority_id, owner_node_key, kind, locator)
);

CREATE TABLE IF NOT EXISTS recovery_points (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  storage_id TEXT NOT NULL REFERENCES recovery_storage_identities(id),
  storage_generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('root','path')),
  path_scope TEXT NULL,
  repository_id TEXT NOT NULL REFERENCES recovery_repositories(id),
  snapshot_id TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','succeeded','partial','failed','completion_unknown')),
  consistency TEXT NOT NULL CHECK (consistency IN ('crash_consistent_live','crash_consistent_stopped','unknown')),
  capture_json TEXT NULL,
  exclusions_json TEXT NOT NULL DEFAULT '[]',
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual','policy','pre_change','pre_restore')),
  actor TEXT NOT NULL,
  source_operation_id TEXT NOT NULL,
  source_node_key TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  capability_version INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER NULL,
  failure_class TEXT NULL,
  CHECK ((kind = 'root' AND path_scope IS NULL) OR (kind = 'path' AND path_scope IS NOT NULL AND path_scope <> '')),
  CHECK (status NOT IN ('succeeded','partial') OR (snapshot_id IS NOT NULL AND capture_json IS NOT NULL)),
  CHECK ((status = 'pending') = (completed_at IS NULL)),
  CHECK (status NOT IN ('failed','completion_unknown') OR failure_class IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_recovery_points_storage
  ON recovery_points(storage_id, kind, status);

${pointHoldsSql('recovery_point_holds')}

CREATE TRIGGER IF NOT EXISTS recovery_points_immutable
  BEFORE UPDATE ON recovery_points
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'recovery point is immutable'); END;

CREATE TRIGGER IF NOT EXISTS recovery_points_held
  BEFORE DELETE ON recovery_points
  WHEN EXISTS (SELECT 1 FROM recovery_point_holds WHERE point_id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'recovery point is held'); END;

CREATE TABLE IF NOT EXISTS recovery_point_verifications (
  id TEXT PRIMARY KEY,
  point_id TEXT NOT NULL REFERENCES recovery_points(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('engine_check_metadata','engine_check_read_data')),
  result TEXT NOT NULL CHECK (result IN ('verified','mismatch','error')),
  verified_at INTEGER NOT NULL,
  operation_id TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_verifications_point
  ON recovery_point_verifications(point_id, verified_at);

CREATE TRIGGER IF NOT EXISTS recovery_point_verifications_append_only
  BEFORE UPDATE ON recovery_point_verifications
  BEGIN SELECT RAISE(ABORT, 'verification records are append-only'); END;

${operationsSql('recovery_operations')}
${OPERATION_INDEXES}

CREATE TABLE IF NOT EXISTS recovery_locks (
  scope TEXT NOT NULL CHECK (scope IN ('storage','repository')),
  resource_key TEXT NOT NULL,
  owner_operation_id TEXT NOT NULL REFERENCES recovery_operations(id),
  process_epoch TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  lease_expires_at INTEGER NULL,
  stale_since INTEGER NULL,
  PRIMARY KEY (scope, resource_key)
);

${restoreIntentsSql('recovery_restore_intents')}
${RESTORE_INTENT_INDEXES}

-- One row per container this restore stopped, written before the first Docker
-- mutation so a restart of Sencho or of the daemon can always release the
-- fence exactly. project_name is the Compose project label, because a caller
-- can key the same workload by either spelling.
CREATE TABLE IF NOT EXISTS recovery_restore_fence_members (
  intent_id TEXT NOT NULL REFERENCES recovery_restore_intents(id),
  container_id TEXT NOT NULL,
  container_name TEXT NOT NULL,
  stack_name TEXT NULL,
  project_name TEXT NULL,
  restart_policy_json TEXT NOT NULL,
  was_running INTEGER NOT NULL,
  released_at INTEGER NULL,
  PRIMARY KEY (intent_id, container_id)
);
CREATE INDEX IF NOT EXISTS idx_recovery_fence_stack
  ON recovery_restore_fence_members(stack_name, project_name);

-- Repository-wide integrity checks (schema v2). restic's check covers the whole
-- repository and its data is deduplicated, so one result is evidence about every
-- point in it, not about the point whose operation happened to run the check.
CREATE TABLE IF NOT EXISTS recovery_repository_checks (
  repository_id TEXT NOT NULL REFERENCES recovery_repositories(id),
  method TEXT NOT NULL CHECK (method IN ('engine_check_metadata','engine_check_read_data')),
  result TEXT NOT NULL CHECK (result IN ('verified','mismatch','error')),
  checked_at INTEGER NOT NULL,
  operation_id TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_repository_checks
  ON recovery_repository_checks(repository_id, checked_at);

${maintenanceRunsSql('recovery_maintenance_runs')}
${FORGOTTEN_POINTS_SQL}

-- The retention policy and schedule, one row. This is deliberately separate from
-- the Compose rollback settings recovery_retention_days and
-- recovery_max_generations: those describe rollback generations, while this
-- row describes repository points. Off by default, so adding it never starts a
-- scheduled run on an existing node.
CREATE TABLE IF NOT EXISTS recovery_retention_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  cron TEXT NOT NULL,
  capacity_warn_percent INTEGER NOT NULL,
  policy_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

-- What the scheduler last handled, so a restart never re-runs a slot and a missed
-- window is reported once. One row, written only when a slot or an outcome moves.
CREATE TABLE IF NOT EXISTS recovery_scheduler_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_slot INTEGER NULL,
  last_run_at INTEGER NULL,
  last_outcome TEXT NULL,
  last_message TEXT NULL,
  updated_at INTEGER NOT NULL
);
`;

export type RecoverySchemaOutcome =
  | { kind: 'current'; version: number }
  | { kind: 'newer'; storedVersion: number }
  /** The migration threw; recovery stays unavailable and Sencho still boots. */
  | { kind: 'failed' };

/**
 * The columns later versions added to tables that already existed. Each is added
 * once, guarded by an existence check, so the migration stays idempotent from
 * v0, v1 and v2 without a version-of-the-migration table.
 */
const ADDED_COLUMNS: ReadonlyArray<{ table: string; column: string; definition: string }> = [
  { table: 'recovery_operations', column: 'request_digest', definition: 'TEXT NULL' },
  // v5. Added before the operations rebuild so an older table has the column to
  // copy. A fresh table already declares it.
  { table: 'recovery_locks', column: 'lease_expires_at', definition: 'INTEGER NULL' },
  // v4. Runs before the v3 rebuild, which recreates the table from
  // `restoreIntentsSql` and copies RESTORE_INTENT_CARRIED_COLUMNS, so a v2
  // table has the column to copy and a v3 table, which skips the rebuild, gains it.
  { table: 'recovery_restore_intents', column: 'target_paths_json', definition: 'TEXT NULL' },
];

function columnExists(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function tableSql(db: Database.Database, table: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string | null } | undefined;
  return row?.sql ?? null;
}

/**
 * SQLite's generalized ALTER TABLE procedure. A CHECK constraint cannot be
 * altered, so the table is rebuilt under a temporary name inside the caller's
 * transaction, its rows copied, and the new table renamed into place. Foreign
 * keys are off for the whole migration, so dropping the old table cannot cascade
 * into a child table.
 */
function rebuildTable(
  db: Database.Database,
  input: {
    table: string;
    newTable: string;
    createSql: string;
    carriedColumns: readonly string[];
    /** Indexes the old table's drop removed. */
    after: string;
  },
): void {
  db.exec(input.createSql);
  const columns = input.carriedColumns.join(', ');
  db.exec(`INSERT INTO ${input.newTable} (${columns}) SELECT ${columns} FROM ${input.table}`);
  db.exec(`DROP TABLE ${input.table}`);
  db.exec(`ALTER TABLE ${input.newTable} RENAME TO ${input.table}`);
  if (input.after) db.exec(input.after);
}

/** True when a table's definition already names what this version adds. */
function definitionHas(db: Database.Database, table: string, marker: string): boolean {
  const sql = tableSql(db, table);
  return sql !== null && sql.includes(marker);
}

/**
 * Apply the recovery schema to `db`. Idempotent: safe on every boot, on a
 * fresh database, and on one an earlier build already migrated.
 */
export function applyRecoverySchema(db: Database.Database): RecoverySchemaOutcome {
  const row = db.prepare('SELECT value FROM system_state WHERE key = ?')
    .get(RECOVERY_SCHEMA_STATE_KEY) as { value: string } | undefined;
  if (row && !/^\d+$/.test(row.value)) throw new Error(`Unreadable ${RECOVERY_SCHEMA_STATE_KEY}`);
  const stored = row ? Number(row.value) : 0;
  if (!Number.isSafeInteger(stored)) {
    throw new Error(`Unreadable ${RECOVERY_SCHEMA_STATE_KEY}`);
  }
  if (stored > RECOVERY_SCHEMA_VERSION) return { kind: 'newer', storedVersion: stored };

  // The rebuild procedure needs the pragmas, and they cannot change inside a
  // transaction, so they are set here and restored however the migration ends.
  const foreignKeysOn = db.pragma('foreign_keys', { simple: true }) === 1;
  if (foreignKeysOn) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(RECOVERY_CORE_SQL);
      for (const added of ADDED_COLUMNS) {
        if (!columnExists(db, added.table, added.column)) {
          db.exec(`ALTER TABLE ${added.table} ADD COLUMN ${added.column} ${added.definition}`);
        }
      }

      // v3: the overwrite phases, the staging/fence columns and the hold kind.
      // A fresh database already has both shapes from the CREATE statements in
      // RECOVERY_CORE_SQL, so each rebuild is guarded by what the stored
      // definition names.
      if (!definitionHas(db, 'recovery_restore_intents', "'swapped'")) {
        db.exec('PRAGMA legacy_alter_table = ON');
        rebuildTable(db, {
          table: 'recovery_restore_intents',
          newTable: 'recovery_restore_intents_v3',
          createSql: restoreIntentsSql('recovery_restore_intents_v3'),
          carriedColumns: RESTORE_INTENT_CARRIED_COLUMNS,
          after: RESTORE_INTENT_INDEXES,
        });
        db.exec('PRAGMA legacy_alter_table = OFF');
      }
      if (!definitionHas(db, 'recovery_point_holds', 'restore_intent')) {
        db.exec('PRAGMA legacy_alter_table = ON');
        rebuildTable(db, {
          table: 'recovery_point_holds',
          newTable: 'recovery_point_holds_v3',
          createSql: pointHoldsSql('recovery_point_holds_v3'),
          carriedColumns: ['point_id', 'holder_kind', 'holder_ref', 'created_at'],
          after: '',
        });
        db.exec('PRAGMA legacy_alter_table = OFF');
      }

      // v5: the operation kind list gains `retention_prune`. A CHECK cannot be
      // altered, so every row is copied into a table that accepts it. Foreign keys
      // are off and legacy_alter_table keeps the child tables' REFERENCES on this
      // name instead of following the temporary table.
      if (!definitionHas(db, 'recovery_operations', 'retention_prune')) {
        db.exec('PRAGMA legacy_alter_table = ON');
        rebuildTable(db, {
          table: 'recovery_operations',
          newTable: 'recovery_operations_v5',
          createSql: operationsSql('recovery_operations_v5'),
          carriedColumns: OPERATION_CARRIED_COLUMNS,
          after: OPERATION_INDEXES,
        });
        db.exec('PRAGMA legacy_alter_table = OFF');
      }

      // The retention run's prune state gained `skipped` for a no-op plan. A
      // table written by an earlier v5 build is rebuilt so it accepts the value.
      if (!definitionHas(db, 'recovery_maintenance_runs', "'skipped'")) {
        db.exec('PRAGMA legacy_alter_table = ON');
        rebuildTable(db, {
          table: 'recovery_maintenance_runs',
          newTable: 'recovery_maintenance_runs_v5b',
          createSql: maintenanceRunsSql('recovery_maintenance_runs_v5b'),
          carriedColumns: MAINTENANCE_RUN_CARRIED_COLUMNS,
          after: '',
        });
        db.exec('PRAGMA legacy_alter_table = OFF');
      }

      // v6: the operation kind list gains `repository_check`, the on-demand
      // repository-wide check. It follows the merged v5 steps above; a table
      // rebuilt by v5 already accepts it, and a v5 table is rebuilt here. Every
      // column is carried, `completed_at` included.
      if (!definitionHas(db, 'recovery_operations', 'repository_check')) {
        db.exec('PRAGMA legacy_alter_table = ON');
        rebuildTable(db, {
          table: 'recovery_operations',
          newTable: 'recovery_operations_v6',
          createSql: operationsSql('recovery_operations_v6'),
          carriedColumns: OPERATION_CARRIED_COLUMNS,
          after: OPERATION_INDEXES,
        });
        db.exec('PRAGMA legacy_alter_table = OFF');
      }

      // A rebuild that lost a row's parent would make every later store read
      // succeed against a record it cannot join; that is a failed migration, not
      // a schema this build may write.
      const violations = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
      if (violations.length > 0) throw new Error('Recovery schema migration left an orphaned row');

      db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)')
        .run(RECOVERY_SCHEMA_STATE_KEY, String(RECOVERY_SCHEMA_VERSION));
      // Created once and never rotated: every storage and repository record this
      // instance owns is keyed by it, so changing it would orphan them all.
      db.prepare('INSERT OR IGNORE INTO system_state (key, value) VALUES (?, ?)')
        .run(RECOVERY_AUTHORITY_STATE_KEY, randomUUID());
    })();
  } finally {
    if (foreignKeysOn) db.pragma('foreign_keys = ON');
  }
  return { kind: 'current', version: RECOVERY_SCHEMA_VERSION };
}
