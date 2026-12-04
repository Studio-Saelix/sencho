/**
 * The one restore-usability predicate. Restore admission, point reads and the
 * retention rank and last-good rules call it, so every field that makes a point
 * unusable is tested here once.
 */
import { describe, it, expect } from 'vitest';
import { pointRestoreEligibility } from '../services/recovery/pointEligibility';
import type { RecoveryPoint } from '../services/recovery/types';

const POINT: Extract<RecoveryPoint, { status: 'succeeded' | 'partial' }> = {
  id: 'point-1',
  schemaVersion: 1,
  storageId: 'storage-1',
  storageGeneration: 2,
  repositoryId: 'repo-1',
  trigger: 'manual',
  actor: 'admin',
  sourceOperationId: 'op-1',
  sourceNodeKey: 'docker-engine:eligibility',
  engineId: 'restic',
  capabilityVersion: 1,
  startedAt: 1,
  kind: 'root',
  pathScope: null,
  status: 'succeeded',
  snapshotId: 'a'.repeat(64),
  consistency: 'crash_consistent_stopped',
  capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
  exclusions: [],
  completedAt: 2,
  failureClass: null,
};

const STORAGE = { id: 'storage-1' };
const REPOSITORY = { id: 'repo-1', active: true };

function assess(overrides: {
  point?: RecoveryPoint | null;
  storage?: { id: string } | null;
  repository?: { id: string; active: boolean } | null;
} = {}) {
  return pointRestoreEligibility({
    point: overrides.point === undefined ? POINT : overrides.point,
    storage: overrides.storage === undefined ? STORAGE : overrides.storage,
    repository: overrides.repository === undefined ? REPOSITORY : overrides.repository,
  });
}

describe('pointRestoreEligibility', () => {
  it('accepts a finished point with a real snapshot, storage and active repository', () => {
    expect(assess()).toEqual({ usable: true, point: POINT, storage: STORAGE, repository: REPOSITORY });
  });

  it('accepts a partial point and a path point because restore accepts them', () => {
    const partial = { ...POINT, status: 'partial' as const, capture: { ...POINT.capture, skippedCount: 2 } };
    const path = { ...POINT, kind: 'path' as const, pathScope: 'uploads/db' };
    expect(assess({ point: partial }).usable).toBe(true);
    expect(assess({ point: path }).usable).toBe(true);
  });

  it('refuses a missing or blank point id', () => {
    expect(assess({ point: null })).toEqual({ usable: false, reason: 'point_missing' });
    expect(assess({ point: { ...POINT, id: '' } })).toEqual({ usable: false, reason: 'point_missing' });
    expect(assess({ point: { ...POINT, id: '   ' } })).toEqual({ usable: false, reason: 'point_missing' });
  });

  it('refuses every unfinished status', () => {
    const pending = { ...POINT, status: 'pending', snapshotId: null, capture: null, exclusions: [], completedAt: null, consistency: 'unknown' } as unknown as RecoveryPoint;
    const failed = { ...POINT, status: 'failed', snapshotId: null, capture: null, exclusions: [], failureClass: 'internal' } as unknown as RecoveryPoint;
    const unknown = { ...POINT, status: 'completion_unknown', snapshotId: null, capture: null, exclusions: [], failureClass: 'interrupted' } as unknown as RecoveryPoint;
    for (const point of [pending, failed, unknown]) {
      expect(assess({ point })).toEqual({ usable: false, reason: 'point_not_finished' });
    }
  });

  it('refuses a missing, blank or whitespace snapshot id', () => {
    for (const snapshotId of ['', '   ', null]) {
      expect(assess({ point: { ...POINT, snapshotId } as unknown as RecoveryPoint }))
        .toEqual({ usable: false, reason: 'snapshot_missing' });
    }
  });

  it('refuses a missing, blank or mismatched repository identity', () => {
    expect(assess({ repository: null })).toEqual({ usable: false, reason: 'repository_missing' });
    expect(assess({ point: { ...POINT, repositoryId: '' } })).toEqual({ usable: false, reason: 'repository_missing' });
    expect(assess({ point: { ...POINT, repositoryId: '   ' } })).toEqual({ usable: false, reason: 'repository_missing' });
    expect(assess({ repository: { id: 'repo-2', active: true } }))
      .toEqual({ usable: false, reason: 'repository_missing' });
  });

  it('refuses a repository that is no longer active', () => {
    expect(assess({ repository: { id: 'repo-1', active: false } }))
      .toEqual({ usable: false, reason: 'repository_replaced' });
  });

  it('refuses a missing, blank or mismatched storage identity', () => {
    expect(assess({ storage: null })).toEqual({ usable: false, reason: 'storage_missing' });
    expect(assess({ point: { ...POINT, storageId: '' } })).toEqual({ usable: false, reason: 'storage_missing' });
    expect(assess({ point: { ...POINT, storageId: '   ' } })).toEqual({ usable: false, reason: 'storage_missing' });
    expect(assess({ storage: { id: 'storage-2' } })).toEqual({ usable: false, reason: 'storage_missing' });
  });
});
