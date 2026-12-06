import { recoveryDb } from './recoveryDb';
import { pointFromRow, type RecoveryPointRow } from './recoveryPoints';
import { RecoveryRepositoryStore } from './repositories';
import {
  DEFAULT_RETENTION_POLICY,
  evaluateRetentionPlan,
  type RetentionStorageEvidence,
  type RetentionPlan,
  type RetentionPointEvidence,
  type RetentionPolicy,
} from './retention';
import type {
  IntegrityMethod,
  IntegrityResult,
  IntegrityVerification,
  PointHolderKind,
  RecoveryPointHold,
  StorageKind,
} from './types';

/**
 * Read one consistent snapshot of the stored point evidence and evaluate it.
 *
 * The plan is a decision and starts no helper or restic command. Both triggers
 * the retention surface has (an administrator asking for a plan, and the guarded
 * execution that follows one) call this function, so they cannot disagree about
 * what is kept.
 *
 * All reads happen in one SQLite transaction: a hold written between reading a
 * point and reading its holds would otherwise let the plan call a protected
 * point a removal candidate. A hold written after the transaction is still a
 * later fact, which is why an executing slice must re-evaluate under the
 * repository lock before it forgets anything.
 */

interface StorageRow {
  id: string;
  storage_key: string;
  kind: StorageKind;
  locator: string;
  generation: number;
  state: 'current' | 'superseded';
}

interface HoldRow {
  point_id: string;
  holder_kind: PointHolderKind;
  holder_ref: string;
  created_at: number;
}

interface VerificationRow {
  id: string;
  point_id: string;
  method: IntegrityMethod;
  result: IntegrityResult;
  verified_at: number;
  operation_id: string | null;
}

interface IntentRefRow {
  id: string;
  point_id: string;
  pre_restore_point_id: string | null;
}

function addToMapList<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

interface EvidenceSnapshot {
  activeRepositoryId: string | null;
  storages: RetentionStorageEvidence[];
}

function readEvidence(): EvidenceSnapshot {
  const db = recoveryDb();
  return db.transaction((): EvidenceSnapshot => {
    // Reading the active pointer inside the same transaction keeps the plan on
    // one snapshot: a repository switch cannot land between the pointer read
    // and the points read.
    const activeRepositoryId = RecoveryRepositoryStore.getInstance().getActive()?.id ?? null;
    const storageRows = db.prepare(`
      SELECT id, storage_key, kind, locator, generation, state
      FROM recovery_storage_identities
      ORDER BY storage_key, generation
    `).all() as StorageRow[];
    const pointRows = db.prepare(
      'SELECT * FROM recovery_points ORDER BY started_at, id',
    ).all() as RecoveryPointRow[];
    const holdRows = db.prepare(`
      SELECT point_id, holder_kind, holder_ref, created_at
      FROM recovery_point_holds
      ORDER BY point_id, holder_kind, holder_ref
    `).all() as HoldRow[];
    // A repository check appends one verification row per point, so the table
    // grows with every check while the decision only needs the latest row for a
    // point. The ordering matches latestVerificationFor: newest first, a
    // non-verified result wins a timestamp tie, then the lower id for a stable
    // order between two results of the same kind.
    const verificationRows = db.prepare(`
      SELECT id, point_id, method, result, verified_at, operation_id
      FROM (
        SELECT id, point_id, method, result, verified_at, operation_id,
          ROW_NUMBER() OVER (
            PARTITION BY point_id
            ORDER BY verified_at DESC,
              CASE WHEN result = 'verified' THEN 1 ELSE 0 END,
              id
          ) AS row_number
        FROM recovery_point_verifications
      )
      WHERE row_number = 1
      ORDER BY point_id
    `).all() as VerificationRow[];
    // A restore intent references the point it restores and the point it takes
    // first, before the work starts. The hold rows are the canonical reference,
    // but an intent that outlived its hold is still a reference that must not be
    // forgotten.
    const intentRows = db.prepare(`
      SELECT id, point_id, pre_restore_point_id
      FROM recovery_restore_intents
      WHERE phase NOT IN ('committed', 'rolled_back')
      ORDER BY id
    `).all() as IntentRefRow[];
    // Points whose snapshot a retention run already removed. They stay as audit
    // rows, but no plan may select them again: read in the same transaction as
    // the points, so a run finishing mid-read cannot make one snapshot both
    // forgotten and a removal candidate.
    const forgottenRows = db.prepare(
      'SELECT point_id FROM recovery_forgotten_points',
    ).all() as Array<{ point_id: string }>;
    const forgottenPointIds = new Set(forgottenRows.map((row) => row.point_id));

    const storageById = new Map(storageRows.map((row) => [row.id, row]));
    const rowsByStorageKey = new Map<string, StorageRow[]>();
    for (const row of storageRows) addToMapList(rowsByStorageKey, row.storage_key, row);

    const pointRowsByStorageKey = new Map<string, RecoveryPointRow[]>();
    for (const row of pointRows) {
      const storage = storageById.get(row.storage_id);
      if (!storage) continue;
      addToMapList(pointRowsByStorageKey, storage.storage_key, row);
    }

    const holdsByPoint = new Map<string, RecoveryPointHold[]>();
    for (const row of holdRows) {
      addToMapList(holdsByPoint, row.point_id, {
        pointId: row.point_id,
        holderKind: row.holder_kind,
        holderRef: row.holder_ref,
        createdAt: row.created_at,
      });
    }

    const verificationsByPoint = new Map<string, IntegrityVerification[]>();
    for (const row of verificationRows) {
      addToMapList(verificationsByPoint, row.point_id, {
        id: row.id,
        pointId: row.point_id,
        method: row.method,
        result: row.result,
        verifiedAt: row.verified_at,
        operationId: row.operation_id,
      });
    }

    const referencesByPoint = new Map<string, string[]>();
    for (const row of intentRows) {
      if (row.point_id) addToMapList(referencesByPoint, row.point_id, row.id);
      if (row.pre_restore_point_id) addToMapList(referencesByPoint, row.pre_restore_point_id, row.id);
    }

    const storages: RetentionStorageEvidence[] = [];
    for (const [storageKey, rows] of rowsByStorageKey) {
      const points = pointRowsByStorageKey.get(storageKey);
      if (!points || points.length === 0) continue;
      // A current row exists for every live identity. The fallback keeps an
      // older database truthful instead of dropping the group.
      const current = rows.find((row) => row.state === 'current')
        ?? rows.reduce((newest, row) => (row.generation > newest.generation ? row : newest));
      const evidencePoints: RetentionPointEvidence[] = points.map((row) => {
        const point = pointFromRow(row);
        return {
          point,
          holds: holdsByPoint.get(point.id) ?? [],
          verifications: verificationsByPoint.get(point.id) ?? [],
          references: [...new Set(referencesByPoint.get(point.id) ?? [])].sort(),
          retired: forgottenPointIds.has(point.id),
        };
      });
      storages.push({
        storageKey,
        kind: current.kind,
        locator: current.locator,
        storageIds: rows.map((row) => row.id),
        currentStorageId: current.id,
        currentGeneration: current.generation,
        points: evidencePoints,
      });
    }
    return { activeRepositoryId, storages };
  })();
}

/** Build the retention dry-run plan from stored evidence. Never mutates a point. */
export function buildRetentionPlan(input: {
  now?: number;
  policy?: Readonly<RetentionPolicy>;
} = {}): RetentionPlan {
  const { activeRepositoryId, storages } = readEvidence();
  return evaluateRetentionPlan({
    now: input.now ?? Date.now(),
    activeRepositoryId,
    storages,
    policy: input.policy ?? DEFAULT_RETENTION_POLICY,
  });
}
