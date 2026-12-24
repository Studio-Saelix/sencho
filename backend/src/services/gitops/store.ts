import type Database from 'better-sqlite3';
import { DatabaseService, type HealthGateRunRow, type StackGitSource } from '../DatabaseService';
import type { GitOpsHistoryCursor, GitOpsHistoryStage } from './history';
import {
  decodeSourceConfirmation,
  encodeSourceConfirmation,
  type SourceConfirmation,
  type StoredSourceConfirmation,
} from './sourceConfirmation';
import {
  decodeArtifactEvidenceJson,
  decodeGitOpsApprovedTargetEffectJson,
  decodeGitOpsJson,
  decodeGitOpsRequiredTargetsJson,
  GitOpsJsonError,
  isPreflightFingerprint,
  isRecord,
} from './json';
import type {
  FutureRolloutAuthorizationBinding,
  GitOpsApplicationRow,
  GitOpsApprovalRow,
  GitOpsArtifactSetRow,
  GitOpsCreateCheckpointRow,
  GitOpsCreatePhase,
  GitOpsGenerationRow,
  GitOpsHistoryRow,
  GitOpsIntentRevisionRow,
  GitOpsRolloutCandidateRow,
  GitOpsRolloutGenerationRow,
  GitOpsTargetCurrentRow,
  ResolveApprovalExpected,
} from './types';

export type LiveBlueprintApplication = {
  id: string;
  targetMode: GitOpsApplicationRow['target_mode'];
  lifecycleStatus: GitOpsApplicationRow['lifecycle_status'];
};

export type AssertNoLiveBlueprintResult =
  | { ok: true }
  | { ok: false; existing: LiveBlueprintApplication };

/**
 * The two controller due scans, exported so tests assert against the real
 * SQL instead of a copy. Each is served by a partial index whose WHERE
 * clause mirrors the query's static terms (see idx_gitops_app_poll_due /
 * idx_gitops_app_retry_due in schema.ts); changing a term here must change
 * it there in the same commit. Both scans cover live Direct sources and
 * converted Blueprint sources that still hold a stack identity. Native
 * Blueprint rows with no `configured_source_stack_name` stay out, matching
 * listActiveSourceApplications, so evaluate() is never woken without a
 * stack to fetch against. Detached rows stay out via lifecycle_status.
 * The poll scan additionally excludes rows with any retry cursor (past or
 * future): retry-due rows arrive via the retry scan, and a row still
 * inside its backoff window must not be refetched by a due poll cursor, so
 * the retry cursor stays the next wake.
 */
export const SOURCE_APPLICATION_MODE_SQL =
  `(target_mode = 'direct' OR (target_mode = 'blueprint' AND configured_source_stack_name IS NOT NULL))`;

export const SOURCES_DUE_FOR_POLL_SQL = `SELECT * FROM gitops_applications
       WHERE ${SOURCE_APPLICATION_MODE_SQL}
         AND lifecycle_status = 'active'
         AND suspended_at IS NULL
         AND active_operation_stage IS NULL
         AND next_poll_at IS NOT NULL
         AND next_poll_at <= ?
         AND retry_at IS NULL
       ORDER BY next_poll_at ASC
       LIMIT ?`;

export const APPLICATIONS_DUE_FOR_RETRY_SQL = `SELECT * FROM gitops_applications
       WHERE retry_at IS NOT NULL
         AND retry_at <= ?
         AND ${SOURCE_APPLICATION_MODE_SQL}
         AND lifecycle_status = 'active'
         AND suspended_at IS NULL
         AND active_operation_stage IS NULL
       ORDER BY retry_at ASC
       LIMIT ?`;

/**
 * The application insert's column list, in the order the values are passed.
 *
 * Held as one list so the placeholder count is derived from it. A hardcoded
 * count is a trap: adding a column here and not to the count compiles cleanly
 * and fails at runtime as a SQLite arity error on the first insert, which is
 * the first write any create path makes.
 */
const APPLICATION_INSERT_COLUMNS = [
  'id',
  'lifecycle_key',
  'lifecycle_status',
  'target_mode',
  'stack_name',
  'configured_source_stack_name',
  'blueprint_id',
  'configured_repo_url',
  'repo_identity_json',
  'configured_ref',
  'compose_paths_json',
  'context_dir',
  'sync_env',
  'env_path',
  'materialization_fingerprint',
  'desired_commit_sha',
  'fetched_commit_sha',
  'fetched_resolved_ref_kind',
  'candidate_generation_id',
  'accepted_generation_id',
  'candidate_plan_blocked',
  'review_required',
  'review_block_reason',
  'artifact_set_id',
  'latest_artifact_set_id',
  'intent_revision_id',
  'rollout_candidate_id',
  'rollout_generation_id',
  'source_acceptance_ref',
  'placement_approval_ref',
  'rollout_authorization_ref',
  'legacy_combined_approval_ref',
  'preflight_fingerprint',
  'latest_preflight_evidence_json',
  'latest_operation_id',
  'active_operation_id',
  'active_operation_stage',
  'active_operation_at',
  'active_generation_id',
  'pause_at',
  'pause_reason',
  'pause_origin',
  'source_suspended_reason',
  'source_policy',
  'placement_policy',
  'rollout_authorization_policy',
  'placement_policy_refusal_reason',
  'placement_policy_refused_at',
  'poll_interval_secs',
  'next_poll_at',
  'attempt_seq',
  'partial_json',
  'failure_stage',
  'failure_class',
  'failure_at',
  'retry_at',
  'retry_count',
  'suspended_at',
  'recovery_ref',
  'recovery_phase',
  'interruption_stage',
  'interruption_at',
  'interruption_operation_id',
  'interruption_generation_id',
  'evidence_fresh_at',
  'evidence_limitations_json',
  'created_at',
  'updated_at',
] as const;

const BULK_CHUNK = 500;

function placeholders(count: number): string {
  return Array(count).fill('?').join(',');
}

function* chunked<T>(items: T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += BULK_CHUNK) yield items.slice(i, i + BULK_CHUNK);
}

/**
 * Rows a request preloaded in bulk so a projection loop reads them from memory.
 *
 * A key present with `undefined` means the row was looked up and is absent; a
 * key that is not present was never requested and falls through to the query,
 * so a read the preload did not anticipate still answers from the database.
 * `applications` and `targets` carry no absent marker: an id missing from either
 * always falls through to the query.
 */
export type GitOpsReadBatch = {
  applications: Map<string, GitOpsApplicationRow>;
  targets: Map<string, GitOpsTargetCurrentRow[]>;
  intents: Map<string, GitOpsIntentRevisionRow | undefined>;
  generations: Map<string, GitOpsGenerationRow | undefined>;
  rolloutCandidates: Map<string, GitOpsRolloutCandidateRow | undefined>;
  gitSources: Map<string, StackGitSource | undefined>;
  /** Keyed by `healthRunKey(nodeId, stackName)`. */
  healthRuns: Map<string, HealthGateRunRow | undefined>;
};

export function healthRunKey(nodeId: number, stackName: string): string {
  return `${nodeId}\u0000${stackName}`;
}

let activeReadBatch: GitOpsReadBatch | null = null;

/**
 * Run a synchronous read loop against a preloaded batch.
 *
 * Synchronous on purpose: the batch is process-wide for the duration of the
 * call, which is only sound because nothing else can run between its start and
 * its end. An async callback would let another request read this request's
 * snapshot, so a returned promise is refused rather than awaited.
 */
export function runWithGitOpsReadBatch<T>(batch: GitOpsReadBatch, fn: () => T): T {
  if (activeReadBatch !== null) throw new Error('a GitOps read batch is already active');
  activeReadBatch = batch;
  try {
    const result = fn();
    if (typeof (result as { then?: unknown } | null)?.then === 'function') throw new Error('a GitOps read batch cannot span an await');
    return result;
  } finally {
    activeReadBatch = null;
  }
}

export class GitOpsStore {
  private static instance: GitOpsStore | undefined;

  static getInstance(): GitOpsStore {
    if (!GitOpsStore.instance) {
      GitOpsStore.instance = new GitOpsStore();
    }
    return GitOpsStore.instance;
  }

  static resetForTests(): void {
    GitOpsStore.instance = undefined;
  }

  private db(): Database.Database {
    return DatabaseService.getInstance().getDb();
  }

  assertNoLiveBlueprintApplication(blueprintId: number): AssertNoLiveBlueprintResult {
    const row = this.db().prepare(
      `SELECT id, target_mode, lifecycle_status
       FROM gitops_applications
       WHERE blueprint_id = ?
         AND lifecycle_status IN ('active','creating')
         AND target_mode IN ('inline_blueprint','blueprint')
       LIMIT 1`,
    ).get(blueprintId) as {
      id: string;
      target_mode: GitOpsApplicationRow['target_mode'];
      lifecycle_status: GitOpsApplicationRow['lifecycle_status'];
    } | undefined;
    if (!row) return { ok: true };
    return {
      ok: false,
      existing: {
        id: row.id,
        targetMode: row.target_mode,
        lifecycleStatus: row.lifecycle_status,
      },
    };
  }

  getApplication(id: string): GitOpsApplicationRow | undefined {
    const batched = activeReadBatch?.applications.get(id);
    if (batched) return batched;
    return this.db().prepare('SELECT * FROM gitops_applications WHERE id = ?').get(id) as GitOpsApplicationRow | undefined;
  }

  getLiveDirectApplication(stackName: string): GitOpsApplicationRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE stack_name = ? AND target_mode = 'direct' AND lifecycle_status IN ('active','creating')`,
    ).get(stackName) as GitOpsApplicationRow | undefined;
  }

  /**
   * The live application for a Blueprint, in either Blueprint mode.
   *
   * One query across both modes because a Blueprint owns at most one live
   * application whichever way it is delivered, and the unique live index
   * enforces exactly that.
   */
  getLiveBlueprintApplication(blueprintId: number): GitOpsApplicationRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE blueprint_id = ?
         AND target_mode IN ('inline_blueprint','blueprint')
         AND lifecycle_status IN ('active','creating')`,
    ).get(blueprintId) as GitOpsApplicationRow | undefined;
  }

  /**
   * Every live Git-managed Blueprint application, enabled or not.
   *
   * The reconciler's content pass uses this rather than the enabled-Blueprint
   * list: preparation is a property of the accepted generation, and a
   * Blueprint the operator disabled still has one waiting to be materialized
   * and resolved.
   */
  listLiveGitManagedApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode = 'blueprint' AND lifecycle_status = 'active'
       ORDER BY created_at ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * The live Blueprint application whose current intent deploys this stack.
   *
   * A Blueprint-managed stack carries no application id on disk, so the stack
   * name is the only identity the owning node has. The lookup joins through the
   * current intent, which is where the deploy stack name is frozen, so a stack
   * left behind by a superseded intent does not resolve to the application that
   * no longer asks for it.
   */
  getLiveBlueprintApplicationByDeployStack(stackName: string): GitOpsApplicationRow | undefined {
    return this.db().prepare(
      `SELECT a.* FROM gitops_applications a
       JOIN gitops_intent_revisions i ON i.id = a.intent_revision_id
       WHERE i.deploy_stack_name = ?
         AND a.target_mode IN ('inline_blueprint','blueprint')
         AND a.lifecycle_status IN ('active','creating')`,
    ).get(stackName) as GitOpsApplicationRow | undefined;
  }

  /**
   * The live Blueprint-mode (or demoted inline) application that still holds
   * the original Direct stack as its credential carrier.
   */
  getLiveBlueprintApplicationBySourceStack(stackName: string): GitOpsApplicationRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE configured_source_stack_name = ?
         AND target_mode IN ('inline_blueprint','blueprint')
         AND lifecycle_status IN ('active','creating')`,
    ).get(stackName) as GitOpsApplicationRow | undefined;
  }

  /** Live Direct application, or the converted Blueprint source that still holds this stack. */
  getLiveSourceApplication(stackName: string): GitOpsApplicationRow | undefined {
    return this.getLiveDirectApplication(stackName)
      ?? this.getLiveBlueprintApplicationBySourceStack(stackName);
  }

  /**
   * Every live application in Blueprint target mode.
   *
   * The one-repository-per-Blueprint guard reads this whole set rather than
   * querying by URL, because a repository has an unbounded number of valid
   * spellings and `configured_repo_url = ?` only ever proves byte equality.
   * The set is bounded by the number of Blueprints: `idx_gitops_app_active_blueprint_any`
   * already holds one live Blueprint application per Blueprint id.
   */
  listLiveBlueprintModeApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode = 'blueprint'
         AND lifecycle_status IN ('active','creating')`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * The only writer allowed to change target_mode. Returns 1 when the
   * expected current mode matched; 0 means the row was gone or already moved.
   */
  updateApplicationTargetBinding(args: {
    id: string;
    expectedMode: GitOpsApplicationRow['target_mode'];
    targetMode: GitOpsApplicationRow['target_mode'];
    stackName: string | null;
    blueprintId: number | null;
    configuredSourceStackName: string | null;
    configuredRepoUrl: string | null;
    updatedAt: number;
  }): number {
    return this.db().prepare(
      `UPDATE gitops_applications
       SET target_mode = ?, stack_name = ?, blueprint_id = ?,
           configured_source_stack_name = ?, configured_repo_url = ?, updated_at = ?
       WHERE id = ? AND target_mode = ?`,
    ).run(
      args.targetMode,
      args.stackName,
      args.blueprintId,
      args.configuredSourceStackName,
      args.configuredRepoUrl,
      args.updatedAt,
      args.id,
      args.expectedMode,
    ).changes;
  }

  /**
   * The most recently detached Direct application for a stack, if any.
   *
   * Consulted only after the live lookup misses. `applicationTombstoned` keeps
   * the configured identity and SHA pointers as frozen facts precisely so the
   * projection can still say what an application was, and `deriveSource` has a
   * `not_live` status for it, but neither could be reached while every entry
   * point filtered to the live rows.
   *
   * `detached` only, never `deleted`. A detached application's files are still
   * on disk and still describe that stack. A deleted one means the stack is
   * gone, so any directory of that name now belongs to something else, and
   * `readAuth` refuses stack-grant reads on deleted rows for the same
   * name-reuse reason.
   *
   * Newest first, because a stack name can be detached and reattached
   * repeatedly and only the latest detachment describes what was there last.
   * `rowid` breaks a tie rather than `id`, which is a random UUID and orders
   * arbitrarily; ties are reachable because a transaction stamps every row it
   * touches with one `envelope.at`.
   */
  getDetachedDirectApplication(stackName: string): GitOpsApplicationRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE stack_name = ? AND target_mode = 'direct' AND lifecycle_status = 'detached'
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 1`,
    ).get(stackName) as GitOpsApplicationRow | undefined;
  }

  /**
   * Whether a detached Direct application exists for this stack name,
   * distinct from "no application was ever created" (the legitimate
   * pre-migration case, where a stack's git-source config predates
   * GitOps tracking entirely). `detached` only, matching
   * getDetachedDirectApplication above and for the same reason:
   * `deleted` is not a safe signal here. Two production paths tombstone
   * an application as `deleted` while deliberately preserving its
   * git-source row so a future upsert or migration can rebuild from it
   * (`gitops/createRecovery.ts`'s checkpointless-create sweep, and
   * `gitops/migrate.ts`'s `tombstoned_missing_stack` outcome) --
   * treating that state as a refusal would be permanent and
   * unrecoverable, since neither upsert() nor migration currently mints
   * a fresh application once a matching migration checkpoint exists.
   * `detach()` itself deletes the git-source row in the same transaction
   * as tombstoning (`detached`), so the window this method exists to
   * catch (tracking removed, config surviving) is a crash between those
   * two writes, not routine operation.
   */
  hasDetachedDirectApplication(stackName: string): boolean {
    return this.getDetachedDirectApplication(stackName) !== undefined;
  }

  /** Direct applications that never reached their success boundary. */
  listCreatingDirectApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode = 'direct' AND lifecycle_status = 'creating'
       ORDER BY created_at ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  /** Every live Direct application, for Direct-only configuration scans. */
  listActiveDirectApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode = 'direct' AND lifecycle_status = 'active'
       ORDER BY stack_name ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * Live sources the controller may reschedule: Direct applications, plus
   * Blueprint-mode applications that still hold a converted stack identity.
   */
  listActiveSourceApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE lifecycle_status = 'active'
         AND ${SOURCE_APPLICATION_MODE_SQL}
       ORDER BY COALESCE(stack_name, configured_source_stack_name) ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  getGeneration(id: string): GitOpsGenerationRow | undefined {
    if (activeReadBatch?.generations.has(id)) return activeReadBatch.generations.get(id);
    return this.db().prepare('SELECT * FROM gitops_generations WHERE id = ?').get(id) as GitOpsGenerationRow | undefined;
  }

  /**
   * The stack's Git source row, for evidence that lives outside the GitOps
   * tables (the manifest cache and the configured source policy). Read-only.
   */
  getStackGitSource(stackName: string): StackGitSource | undefined {
    if (activeReadBatch?.gitSources.has(stackName)) return activeReadBatch.gitSources.get(stackName);
    return DatabaseService.getInstance().getGitSource(stackName);
  }

  /** Latest stack-scoped health gate run on one node, for health drift. Read-only. */
  getLatestStackHealthRun(nodeId: number, stackName: string): HealthGateRunRow | undefined {
    const key = healthRunKey(nodeId, stackName);
    if (activeReadBatch?.healthRuns.has(key)) return activeReadBatch.healthRuns.get(key);
    return DatabaseService.getInstance().getLatestStackHealthGateRun(nodeId, stackName);
  }

  /** The targets of many applications in one pass, grouped by application and ordered by node. */
  listTargetsForApplications(applicationIds: string[]): Map<string, GitOpsTargetCurrentRow[]> {
    const grouped = new Map<string, GitOpsTargetCurrentRow[]>(applicationIds.map((id) => [id, []]));
    for (const chunk of chunked(applicationIds)) {
      const rows = this.db().prepare(
        `SELECT * FROM gitops_target_current WHERE application_id IN (${placeholders(chunk.length)})
         ORDER BY application_id ASC, node_id ASC`,
      ).all(...chunk) as GitOpsTargetCurrentRow[];
      for (const row of rows) grouped.get(row.application_id)?.push(row);
    }
    return grouped;
  }

  getIntentRevisions(ids: string[]): Map<string, GitOpsIntentRevisionRow | undefined> {
    return this.getRowsById<GitOpsIntentRevisionRow>('gitops_intent_revisions', ids);
  }

  getGenerations(ids: string[]): Map<string, GitOpsGenerationRow | undefined> {
    return this.getRowsById<GitOpsGenerationRow>('gitops_generations', ids);
  }

  getRolloutCandidates(ids: string[]): Map<string, GitOpsRolloutCandidateRow | undefined> {
    return this.getRowsById<GitOpsRolloutCandidateRow>('gitops_rollout_candidates', ids);
  }

  /** Rows of `table` by id, every requested id present; an absent row maps to `undefined`. */
  private getRowsById<Row extends { id: string }>(
    table: 'gitops_intent_revisions' | 'gitops_generations' | 'gitops_rollout_candidates',
    ids: string[],
  ): Map<string, Row | undefined> {
    const found = new Map<string, Row | undefined>(ids.map((id) => [id, undefined]));
    for (const chunk of chunked(ids)) {
      const rows = this.db().prepare(
        `SELECT * FROM ${table} WHERE id IN (${placeholders(chunk.length)})`,
      ).all(...chunk) as Row[];
      for (const row of rows) found.set(row.id, row);
    }
    return found;
  }

  listGenerationsForApplication(applicationId: string): GitOpsGenerationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_generations WHERE application_id = ? ORDER BY created_at ASC, id ASC`,
    ).all(applicationId) as GitOpsGenerationRow[];
  }

  /** Generations whose creating reconcile attempt has not durably settled. */
  listGenerationsClaimedByUnsettledAttempts(applicationId: string): GitOpsGenerationRow[] {
    return this.db().prepare(
      `SELECT DISTINCT generation.*
       FROM gitops_generations generation
       JOIN gitops_history started
         ON started.application_id = generation.application_id
        AND started.operation_id = generation.operation_id
        AND started.stage = 'source_reconcile_started'
       WHERE generation.application_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM gitops_history settled
           WHERE settled.application_id = started.application_id
             AND settled.operation_id = started.operation_id
             AND settled.stage = 'source_reconcile_settled'
         )`,
    ).all(applicationId) as GitOpsGenerationRow[];
  }

  getArtifactSet(id: string): GitOpsArtifactSetRow | undefined {
    return this.db().prepare('SELECT * FROM gitops_artifact_sets WHERE id = ?').get(id) as GitOpsArtifactSetRow | undefined;
  }

  /**
   * The newest artifact evidence recorded for one generation, if any.
   *
   * Used when a restore has to rebind an expectation to a generation that is
   * no longer the application's current one. The reader decides whether the row
   * is usable for that generation; this only answers what exists.
   */
  newestArtifactSetIdForGeneration(generationId: string): string | null {
    const row = this.db().prepare(
      `SELECT id FROM gitops_artifact_sets
       WHERE generation_id = ?
       ORDER BY evidence_version DESC LIMIT 1`,
    ).get(generationId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  getIntentRevision(id: string): GitOpsIntentRevisionRow | undefined {
    if (activeReadBatch?.intents.has(id)) return activeReadBatch.intents.get(id);
    return this.db().prepare('SELECT * FROM gitops_intent_revisions WHERE id = ?').get(id) as GitOpsIntentRevisionRow | undefined;
  }

  /**
   * Whether a pin was recorded on an intent newer than `afterIntentId`.
   *
   * `rowid` is the insert order, so a later pin still counts when it shares
   * `created_at` with the intent the approval names. The current intent is
   * excluded: the caller already knows it names no pin.
   */
  hasPinnedIntentAfter(applicationId: string, afterIntentId: string, excludingIntentId: string): boolean {
    const row = this.db().prepare(
      `SELECT 1 AS found FROM gitops_intent_revisions
       WHERE application_id = ?
         AND pinned_node_id IS NOT NULL
         AND id != ?
         AND rowid > (SELECT rowid FROM gitops_intent_revisions WHERE id = ?)
       LIMIT 1`,
    ).get(applicationId, excludingIntentId, afterIntentId) as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Whether any intent other than the current one records a pin.
   *
   * The whole history, for an application with no decomposed placement approval
   * to measure from: such an approval names no intent, so there is nothing to
   * cut the search at, and a pin written two or more intents back and never
   * confirmed is still a pin nobody answered for. Reading one intent back
   * instead let a clear hide behind the next edit, which then placed the freed
   * node without Apply.
   */
  hasPinnedIntentExcept(applicationId: string, excludingIntentId: string): boolean {
    const row = this.db().prepare(
      `SELECT 1 AS found FROM gitops_intent_revisions
       WHERE application_id = ?
         AND pinned_node_id IS NOT NULL
         AND id != ?
       LIMIT 1`,
    ).get(applicationId, excludingIntentId) as { found: number } | undefined;
    return row !== undefined;
  }

  getRolloutCandidate(id: string): GitOpsRolloutCandidateRow | undefined {
    if (activeReadBatch?.rolloutCandidates.has(id)) return activeReadBatch.rolloutCandidates.get(id);
    return this.db().prepare('SELECT * FROM gitops_rollout_candidates WHERE id = ?').get(id) as GitOpsRolloutCandidateRow | undefined;
  }

  getRolloutGeneration(id: string): GitOpsRolloutGenerationRow | undefined {
    return this.db().prepare('SELECT * FROM gitops_rollout_generations WHERE id = ?').get(id) as GitOpsRolloutGenerationRow | undefined;
  }

  /** Every rollout generation the application ever opened, newest first. */
  listRolloutGenerationsForApplication(applicationId: string): GitOpsRolloutGenerationRow[] {
    return this.db().prepare(
      'SELECT * FROM gitops_rollout_generations WHERE application_id = ? ORDER BY created_at DESC',
    ).all(applicationId) as GitOpsRolloutGenerationRow[];
  }

  getApproval(id: string): GitOpsApprovalRow | undefined {
    return this.db().prepare('SELECT * FROM gitops_approvals WHERE id = ?').get(id) as GitOpsApprovalRow | undefined;
  }

  /**
   * The most recent placement approval ever recorded for this application.
   *
   * Read from history rather than through `gitops_applications.placement_approval_ref`,
   * because an intent revision clears that pointer before a new candidate opens.
   * Resolving the baseline through the pointer therefore found nothing on the
   * normal path, and every multi-node candidate was refused as a first placement.
   *
   * The row stays valid as a baseline after a material change: the intent moved,
   * the set an operator last approved did not.
   */
  latestPlacementApproval(applicationId: string): GitOpsApprovalRow | undefined {
    return this.db()
      .prepare(
        `SELECT * FROM gitops_approvals
         WHERE application_id = ? AND kind = 'placement_approval'
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(applicationId) as GitOpsApprovalRow | undefined;
  }

  /**
   * Whether any approval at all ever stood behind this application's placement.
   *
   * Separate from `latestPlacementApproval` because the two answer different
   * questions. That one asks what the current placement was authorized to be,
   * and the decomposed row is the only thing that can answer it. This asks
   * whether the application was ever placed under an operator's authority, and a
   * pre-decomposition `legacy_combined` row answers that even though it names no
   * target set.
   *
   * A migration that carried an approval forward records exactly that row, so an
   * application with one is not a first placement and must not be read as one.
   */
  hasEverHadPlacementAuthority(applicationId: string): boolean {
    const row = this.db()
      .prepare(
        `SELECT 1 AS found FROM gitops_approvals
         WHERE application_id = ? AND kind IN ('placement_approval', 'legacy_combined')
         LIMIT 1`,
      )
      .get(applicationId) as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Whether a placement approval already exists against this intent revision.
   *
   * The replay guard. An application pointer only says an approval is stale, so
   * replaying the *same* current approval passes every currency check and would
   * otherwise mint a second approval row and supersede the generation the first
   * one had just opened.
   *
   * Keyed on the intent and the candidate together. Keying on the intent alone
   * assumed an intent revision opens exactly one candidate, which nothing
   * enforces, so a legitimate approval against a second candidate under the same
   * intent would have been refused as a replay.
   *
   * A pre-existing approval row recorded before the candidate was stored here
   * has a null candidate and is deliberately not matched: refusing on it would
   * block a first approval against a candidate that never had one, which is the
   * opposite of what this guard is for.
   */
  hasPlacementApprovalFor(
    applicationId: string,
    intentRevisionId: string,
    rolloutCandidateId: string,
  ): boolean {
    const row = this.db()
      .prepare(
        `SELECT 1 AS found FROM gitops_approvals
         WHERE application_id = ?
           AND kind = 'placement_approval'
           AND intent_revision_id = ?
           AND rollout_candidate_id = ?
         LIMIT 1`,
      )
      .get(applicationId, intentRevisionId, rolloutCandidateId);
    return row !== undefined;
  }

  getTarget(applicationId: string, nodeId: number): GitOpsTargetCurrentRow | undefined {
    return this.db().prepare(
      'SELECT * FROM gitops_target_current WHERE application_id = ? AND node_id = ?',
    ).get(applicationId, nodeId) as GitOpsTargetCurrentRow | undefined;
  }

  listTargets(applicationId: string): GitOpsTargetCurrentRow[] {
    const batched = activeReadBatch?.targets.get(applicationId);
    if (batched) return batched;
    return this.db().prepare(
      'SELECT * FROM gitops_target_current WHERE application_id = ? ORDER BY node_id ASC',
    ).all(applicationId) as GitOpsTargetCurrentRow[];
  }

  /**
   * Live applications that were mid-operation, on the application row or on any
   * of their targets.
   *
   * Read at boot to reclassify work the previous process never finished. An
   * operation left open reports as still running forever, and offers no actions
   * while it does.
   */
  listApplicationsWithOpenOperations(): GitOpsApplicationRow[] {
    // In-flight recovery phases count as open work on their own, not only when
    // a marker accompanies them. A build before this one wrote no marker for a
    // restore, so a row it left `restoring` would otherwise never be selected,
    // and boot could never reclassify it into a state an operator can clear.
    return this.db().prepare(
      `SELECT a.* FROM gitops_applications a
       WHERE a.lifecycle_status IN ('active','creating')
         AND (
           a.active_operation_stage IS NOT NULL
           OR a.recovery_phase IN ('capturing','restoring','compensating')
           OR EXISTS (
             SELECT 1 FROM gitops_target_current t
             WHERE t.application_id = a.id
               AND (
                 t.active_operation_stage IS NOT NULL
                 OR t.recovery_phase IN ('capturing','restoring','compensating')
               )
           )
         )
       ORDER BY a.created_at ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * The settled result for one exact reconcile attempt, or undefined when
   * that attempt has not settled (or never existed). Used to recover a
   * reservation that already completed rather than repeating the work.
   */
  getSettledAttempt(applicationId: string, operationId: string): GitOpsHistoryRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_history
       WHERE application_id = ? AND operation_id = ? AND stage = 'source_reconcile_settled'
       LIMIT 1`,
    ).get(applicationId, operationId) as GitOpsHistoryRow | undefined;
  }

  /**
   * The reservation row for one exact reconcile attempt, or undefined when
   * it was never reserved. Used to recover this attempt's own recorded
   * follower link (if any), so a follower can be settled from its
   * leader's actual result rather than derived independently of it.
   */
  getStartedAttempt(applicationId: string, operationId: string): GitOpsHistoryRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_history
       WHERE application_id = ? AND operation_id = ? AND stage = 'source_reconcile_started'
       LIMIT 1`,
    ).get(applicationId, operationId) as GitOpsHistoryRow | undefined;
  }

  /**
   * Whether one stage row exists under an exact operation id. Startup
   * recovery of an interrupted dispatch reads the bind this attempt
   * recorded (or failed to record) under its own id, so a bind from some
   * earlier operation can never be mistaken for this one's.
   */
  hasStageRowForAttempt(applicationId: string, operationId: string, stage: GitOpsHistoryStage): boolean {
    return this.db().prepare(
      `SELECT 1 FROM gitops_history
       WHERE application_id = ? AND operation_id = ? AND stage = ?
       LIMIT 1`,
    ).get(applicationId, operationId, stage) !== undefined;
  }

  /**
   * The row for one exact stage under an exact operation id, or undefined
   * when it was never written. The read companion to
   * `hasStageRowForAttempt`, for recovery passes that need the row's own
   * recorded payload (for example the deploy intent's operation id) rather
   * than just its existence.
   */
  getStageRowForAttempt(applicationId: string, operationId: string, stage: GitOpsHistoryStage): GitOpsHistoryRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_history
       WHERE application_id = ? AND operation_id = ? AND stage = ?
       LIMIT 1`,
    ).get(applicationId, operationId, stage) as GitOpsHistoryRow | undefined;
  }

  /**
   * Whether the last deploy, withdrawal or restore of a target is known to
   * have finished with the target on its applied generation. The target row
   * cannot say so on its own: an acknowledgement of a request that had been
   * replaced, and a placement that was severed and revived, both clear the
   * operation and leave the pointer of the version before it. False when the
   * history holds none of these any more: then nothing shows how it ended.
   */
  lastTargetOperationFinished(applicationId: string, nodeId: number): boolean {
    const last = this.db().prepare(
      `SELECT stage, after_json FROM gitops_history
       WHERE application_id = ? AND node_id = ? AND stage IN (
         'blueprint_deploy_started', 'blueprint_deploy_failed', 'blueprint_ack_recorded',
         'blueprint_withdraw_started', 'blueprint_withdraw_failed', 'blueprint_withdrawn',
         'target_tombstoned', 'operation_interrupted', 'rollback_completed', 'recovery_succeeded'
       )
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(applicationId, nodeId) as Pick<GitOpsHistoryRow, 'stage' | 'after_json'> | undefined;
    if (!last) return false;
    if (last.stage === 'rollback_completed') return true;
    if (last.stage !== 'blueprint_ack_recorded' && last.stage !== 'recovery_succeeded') return false;
    const after = decodeGitOpsJson(last.after_json ?? '{}');
    return isRecord(after) && after.supersededAck !== true && after.proven !== false;
  }

  /**
   * Every reservation with no matching settled row, oldest first: an
   * attempt that started but never recorded a result, most likely because
   * the process crashed between reservation and settlement. Startup
   * recovery reconciles these from durable stage evidence rather than
   * leaving them silently open forever.
   *
   * `after` pages strictly forward by (created_at, id), the same cursor
   * shape `queryHistoryRows` uses, and is load-bearing rather than
   * cosmetic: a row a caller cannot settle (its application vanished, a DB
   * error) stays unsettled forever by definition, so without a cursor it
   * would occupy the same "oldest N" window on every future call and hide
   * every genuinely recoverable row behind it once the backlog exceeds one
   * page.
   */
  listUnsettledReconcileAttempts(limit = 200, after?: GitOpsHistoryCursor): GitOpsHistoryRow[] {
    const clauses = ["started.stage = 'source_reconcile_started'"];
    const params: Array<string | number> = [];
    if (after) {
      clauses.push('(started.created_at > ? OR (started.created_at = ? AND started.id > ?))');
      params.push(after.createdAt, after.createdAt, after.id);
    }
    params.push(limit);
    return this.db().prepare(
      `SELECT started.* FROM gitops_history started
       WHERE ${clauses.join(' AND ')}
         AND NOT EXISTS (
           SELECT 1 FROM gitops_history settled
           WHERE settled.application_id = started.application_id
             AND settled.operation_id = started.operation_id
             AND settled.stage = 'source_reconcile_settled'
         )
       ORDER BY started.created_at ASC, started.id ASC
       LIMIT ?`,
    ).all(...params) as GitOpsHistoryRow[];
  }

  /**
   * The most recently settled attempt for an application, for API and UI
   * projection. Distinct from getSettledAttempt, which looks up one exact
   * operation rather than the newest one. Readers authorize the returned
   * row through classifyHistoryRow before exposing it.
   *
   * Ordered by created_at then rowid (SQLite's implicit insertion-order key),
   * not the id column: id is a random UUID and does not sort by recency.
   */
  latestSettledAttempt(applicationId: string): GitOpsHistoryRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_history
       WHERE application_id = ? AND stage = 'source_reconcile_settled'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(applicationId) as GitOpsHistoryRow | undefined;
  }

  /**
   * Direct and Blueprint-mode sources whose poll time has arrived: active,
   * not suspended, no operation in flight, and no retry cursor (the retry
   * scan owns a row in backoff).
   */
  listSourcesDueForPoll(now: number, limit = 200): GitOpsApplicationRow[] {
    return this.db().prepare(SOURCES_DUE_FOR_POLL_SQL).all(now, limit) as GitOpsApplicationRow[];
  }

  /**
   * Active Direct or Blueprint-mode applications with a scheduled retry that
   * has come due: not suspended, no operation in flight. Poll eligibility
   * and retry eligibility are deliberately separate queries, since a retry
   * can be due on an application whose poll cadence would not otherwise
   * select it yet.
   */
  listApplicationsDueForRetry(now: number, limit = 200): GitOpsApplicationRow[] {
    return this.db().prepare(APPLICATIONS_DUE_FOR_RETRY_SQL).all(now, limit) as GitOpsApplicationRow[];
  }

  /** Every live target on one node, across all applications. */
  listActiveTargetsForNode(nodeId: number): GitOpsTargetCurrentRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_target_current
       WHERE node_id = ? AND target_status = 'active'
       ORDER BY application_id ASC`,
    ).all(nodeId) as GitOpsTargetCurrentRow[];
  }

  newestSourceAcceptanceId(applicationId: string, generationId: string): string | null {
    const row = this.db().prepare(
      `SELECT id FROM gitops_approvals
       WHERE application_id = ? AND kind = 'source_acceptance' AND authoritative = 1 AND generation_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get(applicationId, generationId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  getMigrationCheckpoint(scope: string): { scope: string; schema_version: number; fingerprint: string } | undefined {
    return this.db().prepare(
      'SELECT scope, schema_version, fingerprint FROM gitops_migration_checkpoints WHERE scope = ?',
    ).get(scope) as { scope: string; schema_version: number; fingerprint: string } | undefined;
  }

  /**
   * Record that this scope has been migrated at this schema version and
   * configuration fingerprint.
   *
   * Replay is decided from the triple: an unchanged fingerprint skips, a
   * changed one re-runs the matrix. It never licenses upgrading an already
   * justified pointer to a stronger claim.
   */
  upsertMigrationCheckpoint(scope: string, schemaVersion: number, fingerprint: string, at: number): void {
    this.db().prepare(
      `INSERT INTO gitops_migration_checkpoints (scope, schema_version, fingerprint, migrated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         schema_version=excluded.schema_version,
         fingerprint=excluded.fingerprint,
         migrated_at=excluded.migrated_at`,
    ).run(scope, schemaVersion, fingerprint, at);
  }

  replaceApplicationEvidenceLimitations(
    applicationId: string,
    evidenceLimitationsJson: string | null,
    updatedAt: number,
  ): void {
    this.db().prepare(
      `UPDATE gitops_applications SET evidence_limitations_json=?, updated_at=? WHERE id=?`,
    ).run(evidenceLimitationsJson, updatedAt, applicationId);
  }

  /**
   * Persist an application's mutable columns without going through a
   * transition.
   *
   * Used only by migration, which builds a whole row from evidence rather than
   * moving one pointer at a time. Every other writer goes through the
   * transitions so the change lands in history.
   */
  writeApplicationPointers(app: GitOpsApplicationRow): void {
    this.db().prepare(
      `UPDATE gitops_applications SET
        desired_commit_sha=?, fetched_commit_sha=?, accepted_generation_id=?,
        artifact_set_id=?, latest_artifact_set_id=?, evidence_limitations_json=?, updated_at=?
       WHERE id=?`,
    ).run(
      app.desired_commit_sha, app.fetched_commit_sha, app.accepted_generation_id,
      app.artifact_set_id, app.latest_artifact_set_id, app.evidence_limitations_json,
      app.updated_at, app.id,
    );
  }

  insertCreateCheckpoint(row: GitOpsCreateCheckpointRow): void {
    decodeGitOpsJson(row.compose_paths_json);
    this.db().prepare(
      `INSERT INTO gitops_create_checkpoints (
        application_id, stack_name, phase, generation_id, operation_id, repo_url, branch,
        compose_path, compose_paths_json, context_dir, sync_env, env_path, auth_type,
        encrypted_token, encrypted_deploy_key, ssh_known_hosts_entry, ssh_host_key_fingerprint,
        encrypted_ca_bundle,
        auto_apply_on_webhook, auto_deploy_on_apply, commit_sha,
        applied_spec_json, created_managed_root, created_at, updated_at
      ) VALUES (${Array(25).fill('?').join(', ')})`,
    ).run(
      row.application_id, row.stack_name, row.phase, row.generation_id, row.operation_id,
      row.repo_url, row.branch, row.compose_path, row.compose_paths_json, row.context_dir,
      row.sync_env, row.env_path, row.auth_type, row.encrypted_token, row.encrypted_deploy_key,
      row.ssh_known_hosts_entry, row.ssh_host_key_fingerprint, row.encrypted_ca_bundle,
      row.auto_apply_on_webhook,
      row.auto_deploy_on_apply, row.commit_sha, row.applied_spec_json, row.created_managed_root,
      row.created_at, row.updated_at,
    );
  }

  getCreateCheckpoint(applicationId: string): GitOpsCreateCheckpointRow | undefined {
    return this.db().prepare(
      'SELECT * FROM gitops_create_checkpoints WHERE application_id = ?',
    ).get(applicationId) as GitOpsCreateCheckpointRow | undefined;
  }

  listCreateCheckpoints(): GitOpsCreateCheckpointRow[] {
    return this.db().prepare(
      'SELECT * FROM gitops_create_checkpoints ORDER BY created_at ASC',
    ).all() as GitOpsCreateCheckpointRow[];
  }

  /** Advance the phase, and optionally record facts the phase depends on. */
  updateCreateCheckpoint(
    applicationId: string,
    patch: {
      phase?: GitOpsCreatePhase;
      generationId?: string | null;
      commitSha?: string | null;
      appliedSpecJson?: string | null;
      createdManagedRoot?: number;
    },
    at: number,
  ): void {
    const current = this.getCreateCheckpoint(applicationId);
    if (!current) throw new Error('create checkpoint not found');
    this.db().prepare(
      `UPDATE gitops_create_checkpoints SET
        phase=?, generation_id=?, commit_sha=?, applied_spec_json=?,
        created_managed_root=?, updated_at=?
       WHERE application_id=?`,
    ).run(
      patch.phase ?? current.phase,
      patch.generationId === undefined ? current.generation_id : patch.generationId,
      patch.commitSha === undefined ? current.commit_sha : patch.commitSha,
      patch.appliedSpecJson === undefined ? current.applied_spec_json : patch.appliedSpecJson,
      patch.createdManagedRoot ?? current.created_managed_root,
      at,
      applicationId,
    );
  }

  deleteCreateCheckpoint(applicationId: string): void {
    this.db().prepare('DELETE FROM gitops_create_checkpoints WHERE application_id = ?').run(applicationId);
  }

  insertApproval(row: GitOpsApprovalRow): void {
    // Decode every JSON column the resolver will later read, so a malformed
    // payload aborts the write instead of persisting an approval that reads
    // back as absent. Rollout-authorization blast is reserved policy payload
    // and is never a node set, so it is only checked for well-formedness.
    if (row.required_targets_json !== null) decodeGitOpsRequiredTargetsJson(row.required_targets_json);
    if (row.blast_json !== null) {
      if (row.kind === 'placement_approval') decodeGitOpsApprovedTargetEffectJson(row.blast_json);
      else decodeGitOpsJson(row.blast_json);
    }
    if (row.policy_provenance_json !== null) decodeGitOpsJson(row.policy_provenance_json);
    if (row.source_confirmation_json != null && decodeSourceConfirmation(row.source_confirmation_json).status !== 'present') {
      throw new GitOpsJsonError('source_confirmation_json is not a confirmation');
    }
    this.db().prepare(
      `INSERT INTO gitops_approvals (
        id, kind, authority, authoritative, application_id, generation_id, intent_revision_id,
        artifact_set_id, rollout_candidate_id, rollout_generation_id, source_acceptance_ref,
        placement_approval_ref, required_targets_json, preflight_fingerprint, fingerprint,
        blast_json, policy_provenance_json, source_confirmation_json, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.kind, row.authority, row.authoritative, row.application_id, row.generation_id,
      row.intent_revision_id, row.artifact_set_id, row.rollout_candidate_id, row.rollout_generation_id,
      row.source_acceptance_ref, row.placement_approval_ref, row.required_targets_json,
      row.preflight_fingerprint, row.fingerprint, row.blast_json, row.policy_provenance_json,
      row.source_confirmation_json ?? null, row.actor, row.created_at,
    );
  }

  insertApplication(row: GitOpsApplicationRow): void {
    this.db().prepare(
      `INSERT INTO gitops_applications (${APPLICATION_INSERT_COLUMNS.join(', ')})
       VALUES (${APPLICATION_INSERT_COLUMNS.map(() => '?').join(', ')})`,
    ).run(
      row.id, row.lifecycle_key, row.lifecycle_status, row.target_mode, row.stack_name,
      row.configured_source_stack_name, row.blueprint_id,
      row.configured_repo_url, row.repo_identity_json, row.configured_ref, row.compose_paths_json,
      row.context_dir, row.sync_env, row.env_path, row.materialization_fingerprint, row.desired_commit_sha,
      row.fetched_commit_sha, row.fetched_resolved_ref_kind, row.candidate_generation_id, row.accepted_generation_id,
      row.candidate_plan_blocked, row.review_required, row.review_block_reason, row.artifact_set_id, row.latest_artifact_set_id,
      row.intent_revision_id, row.rollout_candidate_id, row.rollout_generation_id, row.source_acceptance_ref,
      row.placement_approval_ref, row.rollout_authorization_ref, row.legacy_combined_approval_ref,
      row.preflight_fingerprint, row.latest_preflight_evidence_json, row.latest_operation_id, row.active_operation_id, row.active_operation_stage,
      row.active_operation_at, row.active_generation_id, row.pause_at, row.pause_reason, row.pause_origin,
      row.source_suspended_reason,
      row.source_policy, row.placement_policy, row.rollout_authorization_policy,
      row.placement_policy_refusal_reason, row.placement_policy_refused_at,
      row.poll_interval_secs, row.next_poll_at, row.attempt_seq, row.partial_json,
      row.failure_stage, row.failure_class, row.failure_at, row.retry_at, row.retry_count, row.suspended_at,
      row.recovery_ref, row.recovery_phase, row.interruption_stage, row.interruption_at,
      row.interruption_operation_id, row.interruption_generation_id, row.evidence_fresh_at,
      row.evidence_limitations_json, row.created_at, row.updated_at,
    );
  }

  insertGeneration(row: GitOpsGenerationRow): void {
    this.db().prepare(
      `INSERT INTO gitops_generations (
        id, application_id, commit_sha, repo_url, configured_ref, resolved_ref_kind, repo_identity_json,
        manifest_version, candidate_dir, applied_dir, expected_invocation_json,
        materialization_fingerprint, validation_ok, plan_blocked, change_plan_fingerprint,
        operation_id, trigger, actor, previous_generation_id, redacted_limitations_json,
        portable_manifest_json, compose_inputs_json, source_policy_evidence_json,
        security_policy_evidence_json, support_requirements_json, compatibility_requirements_json,
        secret_capability_json, created_at
      ) VALUES (${Array(28).fill('?').join(', ')})`,
    ).run(
      row.id, row.application_id, row.commit_sha, row.repo_url, row.configured_ref, row.resolved_ref_kind, row.repo_identity_json,
      row.manifest_version, row.candidate_dir, row.applied_dir, row.expected_invocation_json,
      row.materialization_fingerprint, row.validation_ok, row.plan_blocked, row.change_plan_fingerprint,
      row.operation_id, row.trigger, row.actor, row.previous_generation_id, row.redacted_limitations_json,
      row.portable_manifest_json, row.compose_inputs_json, row.source_policy_evidence_json,
      row.security_policy_evidence_json, row.support_requirements_json, row.compatibility_requirements_json,
      row.secret_capability_json, row.created_at,
    );
  }

  insertArtifactSet(row: GitOpsArtifactSetRow): void {
    const evidence = decodeArtifactEvidenceJson(row.evidence_json);
    if (evidence.kind !== row.qualification) {
      throw new GitOpsJsonError('artifact qualification must match evidence_json.kind');
    }
    if (row.authoritative !== 0) {
      throw new Error('artifact rows must be non-authoritative until qualification is accepted');
    }
    this.db().prepare(
      `INSERT INTO gitops_artifact_sets (
        id, generation_id, evidence_version, authoritative, qualification, evidence_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.generation_id, row.evidence_version, row.authoritative,
      row.qualification, row.evidence_json, row.created_at,
    );
  }

  insertIntentRevision(row: GitOpsIntentRevisionRow): void {
    this.db().prepare(
      `INSERT INTO gitops_intent_revisions (
        id, application_id, blueprint_id, compose_content_sha256, blueprint_revision,
        deploy_stack_name, selector_json, pinned_node_id, cordon_implications_json,
        rollout_strategy_json, runtime_drift_policy, stateful_policy_json,
        health_failure_rollback_policy_json, operation_id, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.application_id, row.blueprint_id, row.compose_content_sha256, row.blueprint_revision,
      row.deploy_stack_name, row.selector_json, row.pinned_node_id, row.cordon_implications_json,
      row.rollout_strategy_json, row.runtime_drift_policy, row.stateful_policy_json,
      row.health_failure_rollback_policy_json, row.operation_id, row.actor, row.created_at,
    );
  }

  /**
   * Set the health-and-rollout policy on an existing intent revision.
   *
   * The policy is the only field on an intent that may change without the
   * revision changing: a health decision is a different authority domain from
   * source, placement, and artifact, so rewriting the whole row (or minting a
   * new one) would invalidate approvals that are still accurate.
   */
  updateIntentHealthPolicy(intentId: string, policyJson: string): void {
    const result = this.db().prepare(
      'UPDATE gitops_intent_revisions SET health_failure_rollback_policy_json = ? WHERE id = ?',
    ).run(policyJson, intentId);
    if (result.changes === 0) throw new Error('intent revision could not be updated');
  }

  insertRolloutCandidate(row: GitOpsRolloutCandidateRow): void {
    decodeGitOpsRequiredTargetsJson(row.required_targets_json);
    this.db().prepare(
      `INSERT INTO gitops_rollout_candidates (
        id, application_id, intent_revision_id, compose_content_sha256, accepted_generation_id,
        artifact_set_id, required_targets_json, authoritative, provenance, operation_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.application_id, row.intent_revision_id, row.compose_content_sha256,
      row.accepted_generation_id, row.artifact_set_id, row.required_targets_json,
      row.authoritative, row.provenance, row.operation_id, row.created_at,
    );
  }

  insertRolloutGeneration(row: GitOpsRolloutGenerationRow): void {
    decodeGitOpsRequiredTargetsJson(row.required_targets_json);
    if (row.preflight_fingerprint !== null && !isPreflightFingerprint(row.preflight_fingerprint)) {
      throw new Error('preflight_fingerprint must be a 64-char hex digest');
    }
    this.db().prepare(
      `INSERT INTO gitops_rollout_generations (
        id, application_id, intent_revision_id, rollout_candidate_id, accepted_generation_id,
        artifact_set_id, placement_approval_ref, source_acceptance_ref, rollout_authorization_ref,
        required_targets_json, preflight_fingerprint, preflight_evidence_json, rollout_strategy_json,
        policy_snapshot_json,
        provenance, supersedes_generation_id, superseded_at, withdrawn_at, operation_id, actor, trigger, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id, row.application_id, row.intent_revision_id, row.rollout_candidate_id,
      row.accepted_generation_id, row.artifact_set_id, row.placement_approval_ref,
      row.source_acceptance_ref, row.rollout_authorization_ref, row.required_targets_json,
      row.preflight_fingerprint, row.preflight_evidence_json, row.rollout_strategy_json,
      row.policy_snapshot_json,
      row.provenance, row.supersedes_generation_id, row.superseded_at, row.withdrawn_at, row.operation_id,
      row.actor, row.trigger, row.created_at,
    );
  }

  markRolloutGenerationSuperseded(id: string, supersededAt: number): void {
    this.db().prepare(
      'UPDATE gitops_rollout_generations SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL',
    ).run(supersededAt, id);
  }

  /**
   * Record that the operator withdrew this rollout.
   *
   * Separate from `superseded_at` on purpose: system supersedes (a preflight
   * drift, a placement invalidation, a re-authorization) must stay
   * distinguishable from the operator's Supersede and Rollback, because only
   * the latter blocks the automatic policy from minting a replacement.
   */
  markRolloutGenerationWithdrawn(id: string, withdrawnAt: number): void {
    this.db().prepare(
      'UPDATE gitops_rollout_generations SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL',
    ).run(withdrawnAt, id);
  }

  /**
   * The newest rollout authorization opened for one accepted source, if any.
   *
   * Ordered by `rowid`: monotonic and never reused, because rows are never
   * deleted. `created_at` alone is not enough, since a clock step backwards can
   * sort an earlier withdrawn row after a later authorization and hide it.
   */
  latestRolloutAuthorizationForAcceptedGeneration(
    applicationId: string,
    acceptedGenerationId: string,
  ): GitOpsRolloutGenerationRow | undefined {
    return this.db().prepare(
      `SELECT * FROM gitops_rollout_generations
       WHERE application_id = ? AND provenance = 'rollout_authorization' AND accepted_generation_id = ?
       ORDER BY rowid DESC LIMIT 1`,
    ).get(applicationId, acceptedGenerationId) as GitOpsRolloutGenerationRow | undefined;
  }

  upsertTarget(row: GitOpsTargetCurrentRow): void {
    this.assertTargetInvariants(row);
    this.db().prepare(
      `INSERT INTO gitops_target_current (
        application_id, node_id, target_status, desired_generation_id, candidate_generation_id,
        applied_generation_id, deployed_generation_id, healthy_generation_id,
        last_health_status, last_health_generation_id, last_health_run_id,
        pending_health_run_id, health_attempts, health_stop_reason, lkg_generation_id,
        lkg_artifact_set_id, lkg_unavailable_at, lkg_unavailable_reason, expected_artifact_set_id,
        latest_artifact_set_id, observed_artifact_identity_json, observed_invocation_json, intent_revision_id,
        rollout_candidate_id, rollout_generation_id, source_acceptance_ref, placement_approval_ref,
        rollout_authorization_ref, legacy_combined_approval_ref, legacy_applied_revision,
        connectivity, latest_stage, active_operation_id, active_operation_stage, active_operation_at,
        active_generation_id, active_intent_revision_id, active_rollout_candidate_id,
        failure_stage, failure_class, failure_at, recovery_ref, recovery_generation_id,
        recovery_phase, recovery_failure_class, recovery_failure_at, interruption_stage, interruption_at, interruption_operation_id,
        interruption_generation_id, interruption_intent_revision_id, interruption_rollout_candidate_id,
        pause_at, pause_reason, retry_at, suspended_at, partial_json, evidence_limitations_json, updated_at
      ) VALUES (${Array(59).fill('?').join(', ')})
      ON CONFLICT(application_id, node_id) DO UPDATE SET
        target_status=excluded.target_status,
        desired_generation_id=excluded.desired_generation_id,
        candidate_generation_id=excluded.candidate_generation_id,
        applied_generation_id=excluded.applied_generation_id,
        deployed_generation_id=excluded.deployed_generation_id,
        healthy_generation_id=excluded.healthy_generation_id,
        last_health_status=excluded.last_health_status,
        last_health_generation_id=excluded.last_health_generation_id,
        last_health_run_id=excluded.last_health_run_id,
        pending_health_run_id=excluded.pending_health_run_id,
        health_attempts=excluded.health_attempts,
        health_stop_reason=excluded.health_stop_reason,
        lkg_generation_id=excluded.lkg_generation_id,
        lkg_artifact_set_id=excluded.lkg_artifact_set_id,
        lkg_unavailable_at=excluded.lkg_unavailable_at,
        lkg_unavailable_reason=excluded.lkg_unavailable_reason,
        expected_artifact_set_id=excluded.expected_artifact_set_id,
        latest_artifact_set_id=excluded.latest_artifact_set_id,
        observed_artifact_identity_json=excluded.observed_artifact_identity_json,
        observed_invocation_json=excluded.observed_invocation_json,
        intent_revision_id=excluded.intent_revision_id,
        rollout_candidate_id=excluded.rollout_candidate_id,
        rollout_generation_id=excluded.rollout_generation_id,
        source_acceptance_ref=excluded.source_acceptance_ref,
        placement_approval_ref=excluded.placement_approval_ref,
        rollout_authorization_ref=excluded.rollout_authorization_ref,
        legacy_combined_approval_ref=excluded.legacy_combined_approval_ref,
        legacy_applied_revision=excluded.legacy_applied_revision,
        connectivity=excluded.connectivity,
        latest_stage=excluded.latest_stage,
        active_operation_id=excluded.active_operation_id,
        active_operation_stage=excluded.active_operation_stage,
        active_operation_at=excluded.active_operation_at,
        active_generation_id=excluded.active_generation_id,
        active_intent_revision_id=excluded.active_intent_revision_id,
        active_rollout_candidate_id=excluded.active_rollout_candidate_id,
        failure_stage=excluded.failure_stage,
        failure_class=excluded.failure_class,
        failure_at=excluded.failure_at,
        recovery_ref=excluded.recovery_ref,
        recovery_generation_id=excluded.recovery_generation_id,
        recovery_phase=excluded.recovery_phase,
        recovery_failure_class=excluded.recovery_failure_class,
        recovery_failure_at=excluded.recovery_failure_at,
        interruption_stage=excluded.interruption_stage,
        interruption_at=excluded.interruption_at,
        interruption_operation_id=excluded.interruption_operation_id,
        interruption_generation_id=excluded.interruption_generation_id,
        interruption_intent_revision_id=excluded.interruption_intent_revision_id,
        interruption_rollout_candidate_id=excluded.interruption_rollout_candidate_id,
        pause_at=excluded.pause_at,
        pause_reason=excluded.pause_reason,
        retry_at=excluded.retry_at,
        suspended_at=excluded.suspended_at,
        partial_json=excluded.partial_json,
        evidence_limitations_json=excluded.evidence_limitations_json,
        updated_at=excluded.updated_at`,
    ).run(
      row.application_id, row.node_id, row.target_status, row.desired_generation_id, row.candidate_generation_id,
      row.applied_generation_id, row.deployed_generation_id, row.healthy_generation_id,
      row.last_health_status, row.last_health_generation_id, row.last_health_run_id,
      row.pending_health_run_id, row.health_attempts, row.health_stop_reason, row.lkg_generation_id,

      row.lkg_artifact_set_id, row.lkg_unavailable_at, row.lkg_unavailable_reason, row.expected_artifact_set_id,
      row.latest_artifact_set_id, row.observed_artifact_identity_json, row.observed_invocation_json, row.intent_revision_id,
      row.rollout_candidate_id, row.rollout_generation_id, row.source_acceptance_ref, row.placement_approval_ref,
      row.rollout_authorization_ref, row.legacy_combined_approval_ref, row.legacy_applied_revision,
      row.connectivity, row.latest_stage, row.active_operation_id, row.active_operation_stage, row.active_operation_at,
      row.active_generation_id, row.active_intent_revision_id, row.active_rollout_candidate_id,
      row.failure_stage, row.failure_class, row.failure_at, row.recovery_ref, row.recovery_generation_id,
      row.recovery_phase, row.recovery_failure_class, row.recovery_failure_at, row.interruption_stage, row.interruption_at, row.interruption_operation_id,
      row.interruption_generation_id, row.interruption_intent_revision_id, row.interruption_rollout_candidate_id,
      row.pause_at, row.pause_reason, row.retry_at, row.suspended_at, row.partial_json,
      row.evidence_limitations_json, row.updated_at,
    );
  }
  /**
   * Targets still pointing at a health run.
   *
   * A target that is awaiting a run whose verdict never arrived is stuck: the
   * queue skips it and reconstruction skips it, so nothing else would ever move
   * it. The startup reconciliation walks this list.
   */
  listTargetsAwaitingHealthRun(): GitOpsTargetCurrentRow[] {
    return this.db()
      .prepare('SELECT * FROM gitops_target_current WHERE pending_health_run_id IS NOT NULL')
      .all() as GitOpsTargetCurrentRow[];
  }

  resolveApprovalRef(id: string, expected: ResolveApprovalExpected): GitOpsApprovalRow | null {
    const row = this.getApproval(id);
    if (!row) return null;
    if (row.application_id !== expected.applicationId) return null;
    if (row.kind !== expected.kind) return null;
    // legacy_combined inverts the flag on purpose. It is a migration marker for
    // an approval made before source acceptance and placement were separable,
    // so it can never stand as proof for either one. Requiring
    // authoritative = 0 is what stops it being copied into a decomposed slot.
    if (expected.kind === 'legacy_combined') {
      if (row.authoritative !== 0 || row.authority !== 'legacy_combined') return null;
      return row;
    }
    if (row.authoritative !== 1) return null;
    if (row.authority !== 'operator' && row.authority !== 'configured_policy') return null;

    if (expected.kind === 'source_acceptance') {
      if (!row.generation_id) return null;
      const generation = this.getGeneration(row.generation_id);
      if (!generation || generation.application_id !== expected.applicationId) return null;
      if (row.generation_id !== expected.generationId) return null;
      return row;
    }

    if (expected.kind === 'placement_approval') {
      if (!row.intent_revision_id || row.intent_revision_id !== expected.intentRevisionId) return null;
      if (!row.blast_json) return null;
      let effect;
      try {
        effect = decodeGitOpsApprovedTargetEffectJson(row.blast_json);
      } catch {
        return null;
      }
      if (!placementEffectCompatible(effect, expected.requiredNodeIds)) return null;
      return row;
    }

    const reconstructed = this.reconstructAuthorizationBinding(row);
    if (!reconstructed) return null;
    if (!authorizationBindingsEqual(reconstructed, expected.binding)) return null;
    const source = this.resolveApprovalRef(reconstructed.sourceAcceptanceRef, {
      kind: 'source_acceptance',
      applicationId: expected.applicationId,
      generationId: expected.binding.acceptedGenerationId,
    });
    if (!source) return null;
    const placement = this.resolveApprovalRef(reconstructed.placementApprovalRef, {
      kind: 'placement_approval',
      applicationId: expected.applicationId,
      intentRevisionId: expected.binding.intentRevisionId,
      requiredNodeIds: expected.binding.requiredNodeIds,
    });
    if (!placement) return null;
    return row;
  }

  reconstructAuthorizationBinding(row: GitOpsApprovalRow): FutureRolloutAuthorizationBinding | null {
    if (row.kind !== 'rollout_authorization') return null;
    if (
      !row.rollout_candidate_id
      || !row.generation_id
      || !row.artifact_set_id
      || !row.intent_revision_id
      || !row.source_acceptance_ref
      || !row.placement_approval_ref
      || !row.required_targets_json
      || !row.preflight_fingerprint
    ) {
      return null;
    }
    if (!isPreflightFingerprint(row.preflight_fingerprint)) return null;
    let required;
    try {
      required = decodeGitOpsRequiredTargetsJson(row.required_targets_json);
    } catch {
      return null;
    }
    return {
      rolloutCandidateId: row.rollout_candidate_id,
      acceptedGenerationId: row.generation_id,
      artifactSetId: row.artifact_set_id,
      intentRevisionId: row.intent_revision_id,
      requiredNodeIds: required.nodeIds,
      sourceAcceptanceRef: row.source_acceptance_ref,
      placementApprovalRef: row.placement_approval_ref,
      preflightFingerprint: row.preflight_fingerprint,
    };
  }

  /**
   * Every live Blueprint-mode application, in both blueprint modes.
   *
   * The portfolio workplace aggregates these alongside Direct applications.
   * `listAuthorizedBlueprintApplications` is not this: it holds the narrower
   * restart-reconstruction set (rollout authorization already minted), which
   * would hide every Blueprint still waiting for its first rollout decision.
   */
  listLiveBlueprintApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode IN ('inline_blueprint','blueprint')
         AND lifecycle_status = 'active'
       ORDER BY blueprint_id ASC`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * Live Blueprint applications that hold a rollout authorization and may
   * need sequential restart reconstruction.
   */
  listAuthorizedBlueprintApplications(): GitOpsApplicationRow[] {
    return this.db().prepare(
      `SELECT * FROM gitops_applications
       WHERE target_mode = 'blueprint'
         AND lifecycle_status = 'active'
         AND rollout_authorization_ref IS NOT NULL`,
    ).all() as GitOpsApplicationRow[];
  }

  /**
   * Stamp the accepted generation and artifact onto a candidate that was
   * opened before source acceptance. Refuses to overwrite a different binding.
   */
  bindRolloutCandidateSource(
    candidateId: string,
    acceptedGenerationId: string,
    artifactSetId: string,
  ): void {
    const candidate = this.getRolloutCandidate(candidateId);
    if (!candidate) throw new Error('rollout candidate not found');
    if (
      candidate.accepted_generation_id !== null
      && candidate.accepted_generation_id !== acceptedGenerationId
    ) {
      throw new Error('rollout candidate already bound to a different generation');
    }
    if (
      candidate.artifact_set_id !== null
      && candidate.artifact_set_id !== artifactSetId
    ) {
      throw new Error('rollout candidate already bound to a different artifact set');
    }
    this.db().prepare(
      `UPDATE gitops_rollout_candidates
       SET accepted_generation_id = ?, artifact_set_id = ?
       WHERE id = ?`,
    ).run(acceptedGenerationId, artifactSetId, candidateId);
  }

  /**
   * Move a candidate's generation binding to the generation an acceptance just
   * recorded, clearing its artifact binding.
   *
   * Distinct from `bindRolloutCandidateSource`, which is the first binding and
   * refuses to overwrite a different one. This is the source-change path: the
   * acceptance cleared the rollout authorization in the same transaction, so
   * the candidate's previous binding describes content nothing may execute any
   * more, and leaving it would make `authorizationIngredients` refuse the new
   * generation for ever. The artifact binding is cleared rather than pointed at
   * the acceptance's seed set, because the freeze that follows advances the
   * application's set to the resolved one and authorization re-stamps both from
   * that resolved set.
   */
  rebindRolloutCandidateSource(applicationId: string, candidateId: string, acceptedGenerationId: string): void {
    const candidate = this.getRolloutCandidate(candidateId);
    if (!candidate) throw new Error('rollout candidate not found');
    if (candidate.application_id !== applicationId) {
      throw new Error('rollout candidate belongs to another application');
    }
    if (candidate.accepted_generation_id === acceptedGenerationId && candidate.artifact_set_id === null) {
      return;
    }
    this.db().prepare(
      `UPDATE gitops_rollout_candidates
       SET accepted_generation_id = ?, artifact_set_id = NULL
       WHERE id = ?`,
    ).run(acceptedGenerationId, candidateId);
  }

  /**
   * The confirmation stored on the current source acceptance.
   *
   * Absent means there is no confirmation object and no legacy placement
   * pointer. That covers a poll and a confirmation a person later released.
   * Present means they confirmed, and the placement inside it may still be
   * null: they confirmed that none was approved. A placement pointer written
   * before the confirmation object existed is read as a confirmation of that
   * placement whose rollout was not allowed to start, the direction that waits
   * for a person rather than rolling out on a claim this build cannot read.
   */
  storedSourceConfirmation(app: GitOpsApplicationRow): StoredSourceConfirmation {
    if (!app.source_acceptance_ref) return { status: 'absent' };
    const acceptance = this.getApproval(app.source_acceptance_ref);
    if (!acceptance || acceptance.kind !== 'source_acceptance') return { status: 'absent' };
    const stored = decodeSourceConfirmation(acceptance.source_confirmation_json);
    if (stored.status === 'absent' && acceptance.placement_approval_ref) {
      return {
        status: 'present',
        confirmation: {
          placementApprovalRef: acceptance.placement_approval_ref,
          rolloutMayStart: false,
        },
      };
    }
    return stored;
  }

  /**
   * The placement pointer inside a stored confirmation, or null when the
   * confirmation named none or the acceptance was not confirmed.
   *
   * This does not tell those two apart. Callers that enforce the confirmation
   * use `storedSourceConfirmation`.
   */
  confirmedPlacementForAcceptance(app: GitOpsApplicationRow): string | null {
    const stored = this.storedSourceConfirmation(app);
    if (stored.status !== 'present') return null;
    return stored.confirmation.placementApprovalRef;
  }

  /**
   * Re-point an acceptance's confirmation at the placement an operator has now
   * authorized, and record that a rollout may start.
   *
   * An operator mint is exempt from the confirmation guard, because asking to
   * authorize the rollout is the decision the confirmation deferred. Without
   * this, that decision would be re-litigated the next time the authorization
   * lapsed and the automatic policy tried again, asking the operator to resume a
   * placement they had already authorized deliberately. Re-pointing rather than
   * clearing keeps the guard working for the next replacement, and recording
   * that a rollout may start is what lets that later attempt proceed.
   */
  recordConfirmedPlacement(applicationId: string, placementApprovalRef: string | null): boolean {
    return this.writeSourceConfirmation(applicationId, {
      placementApprovalRef,
      rolloutMayStart: true,
    });
  }

  /**
   * Release an acceptance's confirmation.
   *
   * The operator's resume is the answer to a hold: they have seen the reason and
   * want the rollout to carry on under the placement and the rollout policy as
   * they stand, so the acceptance is no longer bound to either fact it was
   * confirmed against. Narrow on purpose. The decision itself (generation,
   * authority, actor) is immutable, and what this clears is the precondition
   * this same module attaches to it. The history row keeps the application's
   * placement pointer and rollout policy at that moment. It does not keep the
   * confirmation object, so it cannot separate an acceptance nobody confirmed
   * from one that confirmed no placement was approved.
   */
  releaseConfirmedPlacement(applicationId: string): boolean {
    return this.writeSourceConfirmation(applicationId, null);
  }

  private writeSourceConfirmation(applicationId: string, confirmation: SourceConfirmation | null): boolean {
    const app = this.getApplication(applicationId);
    if (!app?.source_acceptance_ref) return false;
    const acceptance = this.getApproval(app.source_acceptance_ref);
    if (!acceptance || acceptance.kind !== 'source_acceptance') return false;
    const json = confirmation ? encodeSourceConfirmation(confirmation) : null;
    const placement = confirmation?.placementApprovalRef ?? null;
    if ((acceptance.source_confirmation_json ?? null) === json && acceptance.placement_approval_ref === placement) {
      return false;
    }
    const result = this.db().prepare(
      `UPDATE gitops_approvals
       SET placement_approval_ref = ?, source_confirmation_json = ?
       WHERE id = ? AND kind = ?`,
    ).run(placement, json, acceptance.id, 'source_acceptance');
    return result.changes > 0;
  }

  /**
   * Authorization ingredients excluding the preflight fingerprint, so a
   * caller can decide whether minting authorization is possible before
   * writing one.
   */
  authorizationIngredients(app: GitOpsApplicationRow): Omit<
    FutureRolloutAuthorizationBinding,
    'preflightFingerprint'
  > | null {
    if (
      !app.rollout_candidate_id
      || !app.accepted_generation_id
      || !app.artifact_set_id
      || !app.intent_revision_id
      || !app.source_acceptance_ref
      || !app.placement_approval_ref
    ) {
      return null;
    }
    const candidate = this.getRolloutCandidate(app.rollout_candidate_id);
    if (!candidate || candidate.application_id !== app.id) return null;
    if (
      candidate.accepted_generation_id !== null
      && candidate.accepted_generation_id !== app.accepted_generation_id
    ) {
      return null;
    }
    if (
      candidate.artifact_set_id !== null
      && candidate.artifact_set_id !== app.artifact_set_id
    ) {
      return null;
    }
    if (candidate.intent_revision_id !== app.intent_revision_id) return null;
    const generation = this.getGeneration(app.accepted_generation_id);
    if (!generation || generation.application_id !== app.id) return null;
    const artifact = this.getArtifactSet(app.artifact_set_id);
    if (!artifact || artifact.generation_id !== app.accepted_generation_id) return null;
    let required;
    try {
      required = decodeGitOpsRequiredTargetsJson(candidate.required_targets_json);
    } catch {
      return null;
    }
    const source = this.resolveApprovalRef(app.source_acceptance_ref, {
      kind: 'source_acceptance',
      applicationId: app.id,
      generationId: app.accepted_generation_id,
    });
    if (!source) return null;
    const placement = this.resolveApprovalRef(app.placement_approval_ref, {
      kind: 'placement_approval',
      applicationId: app.id,
      intentRevisionId: app.intent_revision_id,
      requiredNodeIds: required.nodeIds,
    });
    if (!placement) return null;
    return {
      rolloutCandidateId: app.rollout_candidate_id,
      acceptedGenerationId: app.accepted_generation_id,
      artifactSetId: app.artifact_set_id,
      intentRevisionId: app.intent_revision_id,
      requiredNodeIds: required.nodeIds,
      sourceAcceptanceRef: app.source_acceptance_ref,
      placementApprovalRef: app.placement_approval_ref,
    };
  }

  currentAuthorizationBinding(app: GitOpsApplicationRow): FutureRolloutAuthorizationBinding | null {
    if (!app.preflight_fingerprint || !isPreflightFingerprint(app.preflight_fingerprint)) {
      return null;
    }
    const ingredients = this.authorizationIngredients(app);
    if (!ingredients) return null;
    return {
      ...ingredients,
      preflightFingerprint: app.preflight_fingerprint,
    };
  }

  private assertTargetInvariants(row: GitOpsTargetCurrentRow): void {
    if (row.lkg_artifact_set_id) {
      const artifact = this.getArtifactSet(row.lkg_artifact_set_id);
      if (!artifact || artifact.generation_id !== row.lkg_generation_id) {
        throw new Error('lkg_artifact_set_id must belong to lkg_generation_id');
      }
    }
    if (row.lkg_unavailable_at !== null && row.lkg_generation_id !== null) {
      throw new Error('lkg unavailability cannot coexist with an LKG generation');
    }
    this.assertArtifactPointer(row.expected_artifact_set_id, row.desired_generation_id);
    this.assertArtifactPointer(row.latest_artifact_set_id, row.desired_generation_id);
    // A pointer to a row that does not exist is rejected, not tolerated: the
    // write is where the bad reference is cheap to find. Tolerating it moves
    // the symptom to derivation, far from the transition that caused it.
    if (row.desired_generation_id) {
      const generation = this.getGeneration(row.desired_generation_id);
      if (!generation || generation.application_id !== row.application_id) {
        throw new Error('target desired generation must belong to the application');
      }
    }
    if (row.candidate_generation_id) {
      const generation = this.getGeneration(row.candidate_generation_id);
      if (!generation || generation.application_id !== row.application_id) {
        throw new Error('target candidate generation must belong to the application');
      }
    }
  }

  private assertArtifactPointer(artifactSetId: string | null, desiredGenerationId: string | null): void {
    if (!artifactSetId) return;
    if (!desiredGenerationId) {
      throw new Error('artifact pointer requires desired_generation_id');
    }
    const artifact = this.getArtifactSet(artifactSetId);
    if (!artifact || artifact.generation_id !== desiredGenerationId) {
      throw new Error('target artifact pointer must belong to desired_generation_id');
    }
  }
}

/**
 * Whether an approved placement effect can authorize this required target set.
 *
 * This is a non-contradiction check, not a coverage check. A node the approval
 * places must be required, and a node it removes must not be, but a required
 * node absent from the effect is fine: it is already converged, so the approved
 * action list has nothing to say about it. An empty effect is therefore valid
 * against any required set. Do not tighten this into set equality; a converged
 * fleet legitimately produces no actions to approve.
 */
export function placementEffectCompatible(
  effect: Array<{ nodeId: number; outcome: 'place' | 'remove' }>,
  requiredNodeIds: readonly number[],
): boolean {
  const required = new Set(requiredNodeIds);
  for (const entry of effect) {
    if (entry.outcome === 'place' && !required.has(entry.nodeId)) return false;
    if (entry.outcome === 'remove' && required.has(entry.nodeId)) return false;
  }
  return true;
}

export function authorizationBindingsEqual(
  left: FutureRolloutAuthorizationBinding,
  right: FutureRolloutAuthorizationBinding,
): boolean {
  if (left.rolloutCandidateId !== right.rolloutCandidateId) return false;
  if (left.acceptedGenerationId !== right.acceptedGenerationId) return false;
  if (left.artifactSetId !== right.artifactSetId) return false;
  if (left.intentRevisionId !== right.intentRevisionId) return false;
  if (left.sourceAcceptanceRef !== right.sourceAcceptanceRef) return false;
  if (left.placementApprovalRef !== right.placementApprovalRef) return false;
  if (left.preflightFingerprint !== right.preflightFingerprint) return false;
  if (left.requiredNodeIds.length !== right.requiredNodeIds.length) return false;
  for (let i = 0; i < left.requiredNodeIds.length; i += 1) {
    if (left.requiredNodeIds[i] !== right.requiredNodeIds[i]) return false;
  }
  return true;
}

export function emptyTargetRow(
  applicationId: string,
  nodeId: number,
  now: number,
): GitOpsTargetCurrentRow {
  return {
    application_id: applicationId,
    node_id: nodeId,
    target_status: 'active',
    desired_generation_id: null,
    candidate_generation_id: null,
    applied_generation_id: null,
    deployed_generation_id: null,
    healthy_generation_id: null,
    last_health_status: null,
    last_health_generation_id: null,
    last_health_run_id: null,
    pending_health_run_id: null,
    health_attempts: 0,
    health_stop_reason: null,
    lkg_generation_id: null,
    lkg_artifact_set_id: null,
    lkg_unavailable_at: null,
    lkg_unavailable_reason: null,
    expected_artifact_set_id: null,
    latest_artifact_set_id: null,
    observed_artifact_identity_json: null,
    observed_invocation_json: null,
    intent_revision_id: null,
    rollout_candidate_id: null,
    rollout_generation_id: null,
    source_acceptance_ref: null,
    placement_approval_ref: null,
    rollout_authorization_ref: null,
    legacy_combined_approval_ref: null,
    legacy_applied_revision: null,
    connectivity: null,
    latest_stage: null,
    active_operation_id: null,
    active_operation_stage: null,
    active_operation_at: null,
    active_generation_id: null,
    active_intent_revision_id: null,
    active_rollout_candidate_id: null,
    failure_stage: null,
    failure_class: null,
    failure_at: null,
    recovery_ref: null,
    recovery_generation_id: null,
    recovery_phase: null,
    recovery_failure_class: null,
    recovery_failure_at: null,
    interruption_stage: null,
    interruption_at: null,
    interruption_operation_id: null,
    interruption_generation_id: null,
    interruption_intent_revision_id: null,
    interruption_rollout_candidate_id: null,
    pause_at: null,
    pause_reason: null,
    retry_at: null,
    suspended_at: null,
    partial_json: null,
    evidence_limitations_json: null,
    updated_at: now,
  };
}
