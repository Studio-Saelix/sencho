import { randomUUID } from 'crypto';
import { recoveryDb } from './recoveryDb';
import type { RecoveryErrorClass, RecoveryPointKind } from './types';

/**
 * The durable record of one guarded retention execution.
 *
 * The operation row says how the run ended. This row says what it was allowed to
 * do (the reviewed plan digest and the exact snapshots), what it actually did
 * (forgotten and remaining points, forget state) and whether a prune ran. It is
 * written in the same admission transaction as the operation and its locks, so
 * a run that was admitted always has this evidence.
 */

export type MaintenanceForgetState = 'pending' | 'partial' | 'complete';
export type MaintenancePruneState = 'pending' | 'succeeded' | 'failed' | 'skipped';

/** One snapshot the administrator approved for removal, in deterministic order. */
export interface ExpectedSnapshot {
  pointId: string;
  snapshotId: string;
  storageKey: string;
  kind: RecoveryPointKind;
  repositoryId: string;
}

export interface MaintenanceRun {
  id: string;
  operationId: string;
  repositoryId: string;
  planDigest: string;
  planGeneratedAt: number;
  policy: unknown;
  expectedSnapshots: ExpectedSnapshot[];
  forgottenPointIds: string[];
  remainingPointIds: string[];
  forgetState: MaintenanceForgetState;
  pruneState: MaintenancePruneState;
  pruneStartedAt: number | null;
  reclaimedBytes: number | null;
  errorClass: RecoveryErrorClass | null;
  createdAt: number;
  updatedAt: number;
}

interface MaintenanceRunRow {
  id: string;
  operation_id: string;
  repository_id: string;
  plan_digest: string;
  plan_generated_at: number;
  policy_json: string;
  expected_snapshots_json: string;
  forgotten_point_ids_json: string;
  remaining_point_ids_json: string;
  forget_state: MaintenanceForgetState;
  prune_state: MaintenancePruneState;
  prune_started_at: number | null;
  reclaimed_bytes: number | null;
  error_class: RecoveryErrorClass | null;
  created_at: number;
  updated_at: number;
}

function parseArray<T>(json: string): T[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function toRun(row: MaintenanceRunRow): MaintenanceRun {
  return {
    id: row.id,
    operationId: row.operation_id,
    repositoryId: row.repository_id,
    planDigest: row.plan_digest,
    planGeneratedAt: row.plan_generated_at,
    policy: (() => {
      try {
        return JSON.parse(row.policy_json) as unknown;
      } catch {
        return null;
      }
    })(),
    expectedSnapshots: parseArray<ExpectedSnapshot>(row.expected_snapshots_json),
    forgottenPointIds: parseArray<string>(row.forgotten_point_ids_json),
    remainingPointIds: parseArray<string>(row.remaining_point_ids_json),
    forgetState: row.forget_state,
    pruneState: row.prune_state,
    pruneStartedAt: row.prune_started_at,
    reclaimedBytes: row.reclaimed_bytes,
    errorClass: row.error_class,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateMaintenanceRunInput {
  operationId: string;
  repositoryId: string;
  planDigest: string;
  planGeneratedAt: number;
  policy: unknown;
  expectedSnapshots: ExpectedSnapshot[];
}

export interface MaintenanceRunUpdate {
  forgottenPointIds?: string[];
  remainingPointIds?: string[];
  forgetState?: MaintenanceForgetState;
  pruneState?: MaintenancePruneState;
  pruneStartedAt?: number | null;
  reclaimedBytes?: number | null;
  errorClass?: RecoveryErrorClass | null;
}

export class MaintenanceRunStore {
  private static instance: MaintenanceRunStore;

  static getInstance(): MaintenanceRunStore {
    if (!MaintenanceRunStore.instance) MaintenanceRunStore.instance = new MaintenanceRunStore();
    return MaintenanceRunStore.instance;
  }

  create(input: CreateMaintenanceRunInput, now = Date.now()): MaintenanceRun {
    const id = randomUUID();
    recoveryDb().prepare(`
      INSERT INTO recovery_maintenance_runs
        (id, operation_id, repository_id, plan_digest, plan_generated_at, policy_json,
         expected_snapshots_json, forgotten_point_ids_json, remaining_point_ids_json,
         forget_state, prune_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', 'pending', 'pending', ?, ?)
    `).run(
      id,
      input.operationId,
      input.repositoryId,
      input.planDigest,
      input.planGeneratedAt,
      JSON.stringify(input.policy),
      JSON.stringify(input.expectedSnapshots),
      now,
      now,
    );
    return this.requireByOperation(input.operationId);
  }

  getByOperation(operationId: string): MaintenanceRun | null {
    const row = recoveryDb().prepare(
      'SELECT * FROM recovery_maintenance_runs WHERE operation_id = ?',
    ).get(operationId) as MaintenanceRunRow | undefined;
    return row ? toRun(row) : null;
  }

  /**
   * The most recent runs, newest first, bounded so a status read never loads the
   * whole history. With a repository id, only that repository's runs.
   */
  listRecent(limit: number, repositoryId?: string): MaintenanceRun[] {
    const count = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = repositoryId === undefined
      ? recoveryDb().prepare(
        'SELECT * FROM recovery_maintenance_runs ORDER BY created_at DESC, id DESC LIMIT ?',
      ).all(count) as MaintenanceRunRow[]
      : recoveryDb().prepare(
        'SELECT * FROM recovery_maintenance_runs WHERE repository_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      ).all(repositoryId, count) as MaintenanceRunRow[];
    return rows.map(toRun);
  }

  /** Apply the fields the worker learned. Every call also moves `updated_at`. */
  update(operationId: string, patch: MaintenanceRunUpdate, now = Date.now()): MaintenanceRun | null {
    const current = this.getByOperation(operationId);
    if (!current) return null;
    recoveryDb().prepare(`
      UPDATE recovery_maintenance_runs
      SET forgotten_point_ids_json = ?, remaining_point_ids_json = ?, forget_state = ?,
          prune_state = ?, prune_started_at = ?, reclaimed_bytes = ?, error_class = ?, updated_at = ?
      WHERE operation_id = ?
    `).run(
      JSON.stringify(patch.forgottenPointIds ?? current.forgottenPointIds),
      JSON.stringify(patch.remainingPointIds ?? current.remainingPointIds),
      patch.forgetState ?? current.forgetState,
      patch.pruneState ?? current.pruneState,
      patch.pruneStartedAt !== undefined ? patch.pruneStartedAt : current.pruneStartedAt,
      patch.reclaimedBytes !== undefined ? patch.reclaimedBytes : current.reclaimedBytes,
      patch.errorClass !== undefined ? patch.errorClass : current.errorClass,
      now,
      operationId,
    );
    return this.getByOperation(operationId);
  }

  private requireByOperation(operationId: string): MaintenanceRun {
    const run = this.getByOperation(operationId);
    if (!run) throw new Error(`maintenance run for operation ${operationId} is missing`);
    return run;
  }
}
