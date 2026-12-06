import type { RecoveryPoint, StorageIdentity } from './types';

/**
 * Why stored point evidence cannot be used for a restore. These are facts about
 * the point and the records it names, not authorization decisions.
 */
export type PointRestoreRefusal =
  | 'point_missing'
  | 'point_not_finished'
  | 'snapshot_missing'
  | 'repository_missing'
  | 'repository_replaced'
  | 'storage_missing'
  /** The point's snapshot was removed by a retention run, so it can never be used again. */
  | 'forgotten';

/** A finished point whose evidence is a usable restore source. */
export type RestorablePoint = Extract<RecoveryPoint, { status: 'succeeded' | 'partial' }>;

export type PointRestoreEligibility<S, R> =
  | { usable: true; point: RestorablePoint; storage: S; repository: R }
  | { usable: false; reason: PointRestoreRefusal };

export interface PointRestoreContext<S extends Pick<StorageIdentity, 'id'>, R extends { id: string; active: boolean }> {
  point: RecoveryPoint | null;
  /** The storage identity row the point names, or null when it is missing. */
  storage: S | null;
  /** The repository row the point names, or null when it is missing. */
  repository: R | null;
  /**
   * True when the point's snapshot was removed by a retention run. The point row
   * stays for audit, so every path that would use the snapshot must refuse it.
   */
  retired?: boolean;
}

/**
 * Whether a point can be restored, from stored records alone. This is the one
 * predicate restore admission, point reads and the retention rank and last-good
 * rules share. A point the restore path would refuse must not take a count rank
 * or the last-good label, or an unusable row can push a trustworthy point out.
 *
 * The fields are the ones every restore path needs: a finished capture, a
 * non-blank snapshot id, a point id, a storage identity row and a repository
 * row that is still the active one. A blank or whitespace identifier is missing
 * even when the schema accepted the string.
 *
 * Authorization is not part of this. The caller checks access first.
 */
export function pointRestoreEligibility<
  S extends Pick<StorageIdentity, 'id'>,
  R extends { id: string; active: boolean },
>(context: PointRestoreContext<S, R>): PointRestoreEligibility<S, R> {
  const { point, storage, repository } = context;
  if (!point || typeof point.id !== 'string' || point.id.trim() === '') {
    return { usable: false, reason: 'point_missing' };
  }
  if (point.status !== 'succeeded' && point.status !== 'partial') {
    return { usable: false, reason: 'point_not_finished' };
  }
  if (typeof point.snapshotId !== 'string' || point.snapshotId.trim() === '') {
    return { usable: false, reason: 'snapshot_missing' };
  }
  if (typeof point.repositoryId !== 'string' || point.repositoryId.trim() === ''
    || !repository || repository.id !== point.repositoryId) {
    return { usable: false, reason: 'repository_missing' };
  }
  if (!repository.active) return { usable: false, reason: 'repository_replaced' };
  if (typeof point.storageId !== 'string' || point.storageId.trim() === ''
    || !storage || storage.id !== point.storageId) {
    return { usable: false, reason: 'storage_missing' };
  }
  // A point whose snapshot was forgotten is kept as an audit row but has no
  // bytes left to restore or read. Checked last so the more fundamental facts
  // (a missing storage or repository) are reported first.
  if (context.retired) return { usable: false, reason: 'forgotten' };
  return { usable: true, point, storage, repository };
}
