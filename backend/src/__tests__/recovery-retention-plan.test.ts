/**
 * The retention evaluator and its dry-run plan.
 *
 * The policy is checked at its boundaries, every protected or unknown point is
 * kept, and the plan is deterministic for the same evidence. The database and
 * route cases cover holds written between two reads, a capture a crash left
 * unfinished, an orphaned point whose stack and generation are gone, expiry,
 * restore-intent references, and the administrator-only read.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import {
  DEFAULT_RETENTION_POLICY,
  PATH_POINT_MAX_AGE_MS,
  PATH_POINT_MAX_COUNT,
  ROOT_POINT_MAX_AGE_MS,
  ROOT_POINT_MAX_COUNT,
  evaluateRetentionPlan,
  type RetentionEvaluationInput,
  type RetentionPointEvidence,
  type RetentionStorageEvidence,
} from '../services/recovery/retention';
import type {
  IntegrityVerification,
  RecoveryPoint,
  RecoveryPointHold,
} from '../services/recovery/types';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const ACTIVE_REPO = 'repo-active';
const OTHER_REPO = 'repo-other';

let seq = 0;

function makePoint(overrides: Record<string, unknown> = {}): RecoveryPoint {
  const completedAt = overrides.completedAt === undefined ? NOW - DAY : overrides.completedAt as number | null;
  const startedAt = overrides.startedAt === undefined ? (completedAt ?? NOW) - 1000 : overrides.startedAt as number;
  return {
    id: `p${++seq}`,
    schemaVersion: 1,
    storageId: 'storage-g1',
    storageGeneration: 1,
    kind: 'root',
    pathScope: null,
    repositoryId: ACTIVE_REPO,
    snapshotId: 'snap',
    status: 'succeeded',
    consistency: 'crash_consistent_live',
    capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
    exclusions: [],
    trigger: 'manual',
    actor: 'admin',
    sourceOperationId: 'op',
    sourceNodeKey: 'docker-engine:retention',
    engineId: 'engine',
    capabilityVersion: 1,
    startedAt,
    completedAt,
    failureClass: null,
    ...overrides,
  } as RecoveryPoint;
}

function makeEvidence(
  point: RecoveryPoint,
  overrides: {
    holds?: RecoveryPointHold[];
    verifications?: IntegrityVerification[];
    references?: string[];
  } = {},
): RetentionPointEvidence {
  return {
    point,
    holds: overrides.holds ?? [],
    verifications: overrides.verifications ?? [],
    references: overrides.references ?? [],
    retired: false,
  };
}

function verified(point: RecoveryPoint, result: IntegrityVerification['result'] = 'verified', at = NOW - DAY): IntegrityVerification {
  return {
    id: `v-${point.id}`,
    pointId: point.id,
    method: 'engine_check_metadata',
    result,
    verifiedAt: at,
    operationId: null,
  };
}

function makeStorage(
  points: RetentionPointEvidence[],
  overrides: Partial<RetentionStorageEvidence> = {},
): RetentionStorageEvidence {
  const currentStorageId = overrides.currentStorageId ?? 'storage-g1';
  return {
    storageKey: 'storage-key',
    kind: 'named_volume',
    locator: 'data',
    currentStorageId,
    currentGeneration: 1,
    storageIds: [...new Set([currentStorageId, ...points.map((evidence) => evidence.point.storageId)])],
    points,
    ...overrides,
  };
}

function plan(storages: RetentionStorageEvidence[], patch: Partial<RetentionEvaluationInput> = {}) {
  return evaluateRetentionPlan({ now: NOW, activeRepositoryId: ACTIVE_REPO, storages, ...patch });
}

function pointPlan(storages: RetentionStorageEvidence[], storageKey = 'storage-key') {
  const found = plan(storages).storages.find((storage) => storage.storageKey === storageKey);
  expect(found).toBeDefined();
  return found!;
}

function byId(storage: ReturnType<typeof pointPlan>, id: string) {
  const found = storage.points.find((entry) => entry.pointId === id);
  expect(found).toBeDefined();
  return found!;
}

describe('retention policy defaults', () => {
  it('locks the owner selected age and count limits', () => {
    expect(PATH_POINT_MAX_AGE_MS).toBe(14 * DAY);
    expect(PATH_POINT_MAX_COUNT).toBe(100);
    expect(ROOT_POINT_MAX_AGE_MS).toBe(30 * DAY);
    expect(ROOT_POINT_MAX_COUNT).toBe(10);
    expect(DEFAULT_RETENTION_POLICY).toEqual({
      version: 1,
      pathPoints: { maxAgeMs: 14 * DAY, maxCount: 100 },
      rootPoints: { maxAgeMs: 30 * DAY, maxCount: 10 },
    });
    expect(Object.isFrozen(DEFAULT_RETENTION_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RETENTION_POLICY.pathPoints)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RETENTION_POLICY.rootPoints)).toBe(true);
  });
});

describe('age and count boundaries', () => {
  it('keeps a complete verified root inside the window and names the reason', () => {
    const anchor = makePoint({ completedAt: NOW });
    const root = makePoint();
    const storage = pointPlan([makeStorage([
      makeEvidence(anchor, { verifications: [verified(anchor)] }),
      makeEvidence(root, { verifications: [verified(root)] }),
    ])]);
    expect(byId(storage, root.id)).toMatchObject({
      decision: 'keep',
      reasons: ['within_retention'],
      rank: 2,
      ageMs: DAY,
    });
  });

  it('removes a verified root only when a newer verified root keeps the last-good label', () => {
    const anchor = makePoint({ completedAt: NOW - DAY });
    const old = makePoint({ completedAt: NOW - 30 * DAY - 1 });
    const storage = pointPlan([makeStorage([
      makeEvidence(anchor, { verifications: [verified(anchor)] }),
      makeEvidence(old, { verifications: [verified(old, 'verified', NOW - 30 * DAY)] }),
    ])]);
    expect(byId(storage, anchor.id).reasons).toContain('last_verified_good_root');
    expect(byId(storage, old.id)).toMatchObject({ decision: 'remove', reasons: ['over_age_limit'] });
  });

  it('measures expiry from completion, inclusive at the limit', () => {
    const anchor = makePoint({ completedAt: NOW - DAY });
    const atLimit = makePoint({ completedAt: NOW - ROOT_POINT_MAX_AGE_MS });
    const overLimit = makePoint({ completedAt: NOW - ROOT_POINT_MAX_AGE_MS - 1 });
    const storage = pointPlan([makeStorage([
      makeEvidence(anchor, { verifications: [verified(anchor)] }),
      makeEvidence(atLimit, { verifications: [verified(atLimit)] }),
      makeEvidence(overLimit, { verifications: [verified(overLimit)] }),
    ])]);
    expect(byId(storage, atLimit.id)).toMatchObject({ decision: 'keep', reasons: ['within_retention'] });
    expect(byId(storage, overLimit.id)).toMatchObject({ decision: 'remove', reasons: ['over_age_limit'] });
  });

  it('keeps the last verified good root beyond both the age and count limits', () => {
    const roots = Array.from({ length: 12 }, (_, index) => makePoint({
      completedAt: NOW - 40 * DAY - index * 1000,
    }));
    const storage = pointPlan([makeStorage(
      roots.map((root) => makeEvidence(root, { verifications: [verified(root)] })),
    )]);
    const lastGood = byId(storage, roots[0].id);
    expect(lastGood.decision).toBe('keep');
    expect(lastGood.reasons).toEqual(['last_verified_good_root']);
    expect(lastGood.rank).toBe(1);
    // The eleventh and twelfth roots are outside the count cap and also too old.
    expect(byId(storage, roots[10].id)).toMatchObject({
      decision: 'remove',
      reasons: ['over_age_limit', 'over_count_limit'],
    });
    expect(storage.points.filter((entry) => entry.decision === 'keep')).toHaveLength(1);
  });

  it('keeps exactly the count cap when every point is fresh', () => {
    const points = Array.from({ length: PATH_POINT_MAX_COUNT }, (_, index) => makePoint({
      kind: 'path',
      pathScope: `uploads/${index}`,
      completedAt: NOW - DAY - index * 1000,
    }));
    const storage = pointPlan([makeStorage(points.map((point) => makeEvidence(point)))]);
    expect(storage.points).toHaveLength(PATH_POINT_MAX_COUNT);
    expect(storage.points.every((entry) => entry.decision === 'keep')).toBe(true);
    expect(Math.max(...storage.points.map((entry) => entry.rank ?? 0))).toBe(PATH_POINT_MAX_COUNT);
  });

  it('keeps held and referenced path points beyond the count cap without making them removable', () => {
    const fresh = Array.from({ length: PATH_POINT_MAX_COUNT }, (_, index) => makePoint({
      kind: 'path',
      pathScope: `uploads/${index}`,
      completedAt: NOW - DAY - index * 1000,
    }));
    const held = makePoint({ kind: 'path', pathScope: 'uploads/held', completedAt: NOW - 20 * DAY });
    const referenced = makePoint({ kind: 'path', pathScope: 'uploads/referenced', completedAt: NOW - 20 * DAY });
    const unprotected = makePoint({ kind: 'path', pathScope: 'uploads/old', completedAt: NOW - 20 * DAY });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point)),
      makeEvidence(held, { holds: [{ pointId: held.id, holderKind: 'operator', holderRef: 'keep', createdAt: NOW }] }),
      makeEvidence(referenced, { references: ['intent-1'] }),
      makeEvidence(unprotected),
    ])]);
    expect(byId(storage, held.id)).toMatchObject({ decision: 'keep', reasons: ['held'] });
    expect(byId(storage, referenced.id)).toMatchObject({ decision: 'keep', reasons: ['referenced'] });
    expect(byId(storage, unprotected.id)).toMatchObject({
      decision: 'remove',
      reasons: ['over_age_limit', 'over_count_limit'],
    });
    // A held point still takes a rank, so a hold cannot let the retained set
    // grow by leaving its slot out of the count.
    expect(byId(storage, held.id).rank!).toBeGreaterThan(PATH_POINT_MAX_COUNT);
    expect(byId(storage, referenced.id).rank!).toBeGreaterThan(PATH_POINT_MAX_COUNT);
    expect(storage.points.filter((entry) => entry.decision === 'keep')).toHaveLength(PATH_POINT_MAX_COUNT + 2);
  });
});

describe('trusted evidence and count ranks', () => {
  const freshRoots = (count: number) => Array.from({ length: count }, (_, index) => makePoint({
    completedAt: NOW - (index + 1) * DAY,
  }));

  it('does not let a future-dated root consume a count rank and remove an in-policy root', () => {
    const fresh = freshRoots(10);
    const skewed = makePoint({ completedAt: NOW + 5 * 60 * 1000 + 1 });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
      makeEvidence(skewed, { verifications: [verified(skewed)] }),
    ])]);
    for (const [index, point] of fresh.entries()) {
      expect(byId(storage, point.id).rank).toBe(index + 1);
      expect(byId(storage, point.id).decision).toBe('keep');
    }
    expect(byId(storage, skewed.id)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(storage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);
  });

  it('does not let a future-dated partial path point consume a count rank', () => {
    const fresh = Array.from({ length: PATH_POINT_MAX_COUNT }, (_, index) => makePoint({
      kind: 'path',
      pathScope: `uploads/${index}`,
      completedAt: NOW - DAY - index * 1000,
    }));
    const skewed = makePoint({
      kind: 'path',
      pathScope: 'uploads/skewed',
      status: 'partial',
      completedAt: NOW + 5 * 60 * 1000 + 1,
    });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point)),
      makeEvidence(skewed),
    ])]);
    expect(storage.points.every((entry) => entry.decision === 'keep')).toBe(true);
    expect(fresh.every((point, index) => byId(storage, point.id).rank === index + 1)).toBe(true);
    expect(byId(storage, skewed.id)).toMatchObject({
      decision: 'keep',
      reasons: ['partial_capture', 'evidence_inconsistent'],
      rank: null,
    });
  });

  it('still ranks a completion exactly at the skew allowance', () => {
    const fresh = freshRoots(9);
    const boundary = makePoint({ completedAt: NOW + 5 * 60 * 1000 });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
      makeEvidence(boundary, { verifications: [verified(boundary)] }),
    ])]);
    expect(byId(storage, boundary.id).reasons).not.toContain('evidence_inconsistent');
    expect(byId(storage, boundary.id).rank).toBe(1);
    expect(storage.points.every((entry) => entry.decision === 'keep')).toBe(true);
  });

  it('does not let partial or failed-check roots consume a count rank', () => {
    const cases: Array<{
      name: string;
      point: () => RecoveryPoint;
      verifications?: (point: RecoveryPoint) => IntegrityVerification[];
    }> = [
      {
        name: 'a partial root',
        point: () => makePoint({
          status: 'partial',
          completedAt: NOW - 30 * 60 * 1000,
          capture: { fileCount: 1, byteCount: 1, skippedCount: 2 },
        }),
        // A partial point can still carry a verified repository check. The
        // completeness rule must exclude it from the rank on its own.
        verifications: (point) => [verified(point)],
      },
      {
        name: 'a succeeded root with skipped entries',
        point: () => makePoint({
          completedAt: NOW - 30 * 60 * 1000,
          capture: { fileCount: 1, byteCount: 1, skippedCount: 1 },
        }),
        verifications: (point) => [verified(point)],
      },
      {
        name: 'an unverified root',
        point: () => makePoint({ completedAt: NOW - 30 * 60 * 1000 }),
      },
      {
        name: 'a root whose latest check errored',
        point: () => makePoint({ completedAt: NOW - 30 * 60 * 1000 }),
        verifications: (point) => [verified(point, 'error')],
      },
      {
        name: 'a root whose latest check found a mismatch',
        point: () => makePoint({ completedAt: NOW - 30 * 60 * 1000 }),
        verifications: (point) => [verified(point, 'mismatch')],
      },
    ];

    for (const testCase of cases) {
      const fresh = freshRoots(10);
      const suspect = testCase.point();
      const storage = pointPlan([makeStorage([
        ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
        makeEvidence(suspect, {
          verifications: testCase.verifications ? testCase.verifications(suspect) : [],
        }),
      ])]);
      expect(byId(storage, suspect.id).decision).toBe('keep');
      expect(byId(storage, suspect.id).rank).toBeNull();
      for (const [index, point] of fresh.entries()) {
        expect(byId(storage, point.id).rank).toBe(index + 1);
        expect(byId(storage, point.id).decision).toBe('keep');
      }
      expect(storage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);
    }
  });

  it('does not let a failed-check path point consume a count rank', () => {
    for (const result of ['error', 'mismatch'] as const) {
      const fresh = Array.from({ length: PATH_POINT_MAX_COUNT }, (_, index) => makePoint({
        kind: 'path',
        pathScope: `uploads/${index}`,
        completedAt: NOW - DAY - index * 1000,
      }));
      const suspect = makePoint({
        kind: 'path',
        pathScope: 'uploads/check',
        completedAt: NOW - 30 * 60 * 1000,
      });
      const storage = pointPlan([makeStorage([
        ...fresh.map((point) => makeEvidence(point)),
        makeEvidence(suspect, { verifications: [verified(suspect, result)] }),
      ])]);
      expect(byId(storage, suspect.id).decision).toBe('keep');
      expect(byId(storage, suspect.id).rank).toBeNull();
      expect(fresh.every((point, index) => byId(storage, point.id).rank === index + 1)).toBe(true);
      expect(storage.points.every((entry) => entry.decision === 'keep')).toBe(true);
    }
  });
});

describe('restore usability and count ranks', () => {
  const freshRoots = (count: number) => Array.from({ length: count }, (_, index) => makePoint({
    completedAt: NOW - (index + 1) * DAY,
  }));

  it('does not let a blank snapshot id consume a rank or take the last-good label', () => {
    const fresh = freshRoots(10);
    const blankRoot = makePoint({ snapshotId: '', completedAt: NOW - 30 * 60 * 1000 });
    const rootStorage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
      makeEvidence(blankRoot, { verifications: [verified(blankRoot)] }),
    ])]);
    expect(byId(rootStorage, blankRoot.id)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(byId(rootStorage, blankRoot.id).reasons).not.toContain('last_verified_good_root');
    for (const [index, point] of fresh.entries()) {
      expect(byId(rootStorage, point.id).rank).toBe(index + 1);
      expect(byId(rootStorage, point.id).decision).toBe('keep');
    }
    expect(rootStorage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);

    const freshPaths = Array.from({ length: PATH_POINT_MAX_COUNT }, (_, index) => makePoint({
      kind: 'path',
      pathScope: `uploads/${index}`,
      completedAt: NOW - DAY - index * 1000,
    }));
    const blankPath = makePoint({
      kind: 'path',
      pathScope: 'uploads/blank',
      snapshotId: '',
      completedAt: NOW - 30 * 60 * 1000,
    });
    const pathStorage = pointPlan([makeStorage([
      ...freshPaths.map((point) => makeEvidence(point)),
      makeEvidence(blankPath),
    ])]);
    expect(byId(pathStorage, blankPath.id)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(freshPaths.every(
      (point, index) => byId(pathStorage, point.id).rank === index + 1
        && byId(pathStorage, point.id).decision === 'keep',
    )).toBe(true);
  });

  it('does not let a whitespace snapshot id rank or take the last-good label', () => {
    const fresh = freshRoots(10);
    const whitespace = makePoint({ snapshotId: '   ', completedAt: NOW - 30 * 60 * 1000 });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
      makeEvidence(whitespace, { verifications: [verified(whitespace)] }),
    ])]);
    expect(byId(storage, whitespace.id)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(storage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);
  });

  it('does not let a blank or unknown storage identity consume a count rank', () => {
    const cases = [
      { id: '', storageIds: ['storage-g1'] },
      { id: 'missing-storage', storageIds: ['storage-g1'] },
    ];
    for (const testCase of cases) {
      const fresh = freshRoots(10);
      const suspect = makePoint({ storageId: testCase.id, completedAt: NOW - 30 * 60 * 1000 });
      const storage = pointPlan([makeStorage([
        ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
        makeEvidence(suspect, { verifications: [verified(suspect)] }),
      ], { storageIds: testCase.storageIds })]);
      expect(byId(storage, suspect.id)).toMatchObject({
        decision: 'keep',
        reasons: ['evidence_inconsistent'],
        rank: null,
      });
      for (const [index, point] of fresh.entries()) {
        expect(byId(storage, point.id).rank).toBe(index + 1);
      }
      expect(storage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);
    }
  });

  it('does not let a blank point id consume a count rank or be last good', () => {
    const fresh = freshRoots(10);
    const blankId = makePoint({ id: '', completedAt: NOW - 30 * 60 * 1000 });
    const storage = pointPlan([makeStorage([
      ...fresh.map((point) => makeEvidence(point, { verifications: [verified(point)] })),
      makeEvidence(blankId, { verifications: [verified(blankId)] }),
    ])]);
    expect(byId(storage, '')).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(storage.points.filter((entry) => entry.decision === 'remove')).toHaveLength(0);
  });

  it('keeps the real verified root and not a blank snapshot root under a zero policy', () => {
    const real = makePoint({ completedAt: NOW - 40 * DAY });
    const blank = makePoint({ snapshotId: '', completedAt: NOW - 39 * DAY });
    const result = evaluateRetentionPlan({
      now: NOW,
      activeRepositoryId: ACTIVE_REPO,
      storages: [makeStorage([
        makeEvidence(real, { verifications: [verified(real)] }),
        makeEvidence(blank, { verifications: [verified(blank)] }),
      ])],
      policy: {
        version: 2,
        pathPoints: { maxAgeMs: 0, maxCount: 0 },
        rootPoints: { maxAgeMs: 0, maxCount: 0 },
      },
    });
    const points = result.storages[0].points;
    expect(points.find((entry) => entry.pointId === real.id)).toMatchObject({
      decision: 'keep',
      reasons: ['last_verified_good_root'],
    });
    expect(points.find((entry) => entry.pointId === blank.id)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
  });
});

describe('unknown and partial evidence', () => {
  const anchor = () => makePoint({ completedAt: NOW - DAY });

  const cases: Array<{
    name: string;
    point: (createdAt: number) => RecoveryPoint;
    verifications?: (point: RecoveryPoint) => IntegrityVerification[];
    reason: string;
  }> = [
    {
      name: 'a capture a crash left pending',
      point: (at) => makePoint({ status: 'pending', snapshotId: null, capture: null, consistency: 'unknown', completedAt: null, startedAt: at }),
      reason: 'pending_capture',
    },
    {
      name: 'a capture whose completion is unknown',
      point: (at) => makePoint({ status: 'completion_unknown', snapshotId: null, capture: null, completedAt: at, failureClass: 'interrupted' }),
      reason: 'completion_unknown',
    },
    {
      name: 'a failed capture',
      point: (at) => makePoint({ status: 'failed', snapshotId: null, capture: null, completedAt: at, failureClass: 'interrupted' }),
      reason: 'failed_capture',
    },
    {
      name: 'a partial capture',
      point: (at) => makePoint({ status: 'partial', completedAt: at, capture: { fileCount: 1, byteCount: 1, skippedCount: 4 } }),
      reason: 'partial_capture',
    },
    {
      name: 'a complete root that was never verified',
      point: (at) => makePoint({ completedAt: at }),
      reason: 'integrity_unverified',
    },
    {
      name: 'a root whose latest verification errored',
      point: (at) => makePoint({ completedAt: at }),
      verifications: (point) => [verified(point, 'error')],
      reason: 'integrity_unverified',
    },
    {
      name: 'a root whose latest verification found a mismatch',
      point: (at) => makePoint({ completedAt: at }),
      verifications: (point) => [verified(point, 'mismatch')],
      reason: 'integrity_mismatch',
    },
    {
      name: 'a completion time in the future',
      point: () => makePoint({ completedAt: NOW + 10 * 60 * 1000 }),
      reason: 'evidence_inconsistent',
    },
  ];

  for (const testCase of cases) {
    it(`keeps ${testCase.name} beyond the age limit`, () => {
      const fresh = anchor();
      const suspect = testCase.point(NOW - 40 * DAY);
      const verifications = [
        verified(fresh),
        ...(testCase.verifications ? testCase.verifications(suspect) : []),
      ];
      const storage = pointPlan([makeStorage([
        makeEvidence(fresh, { verifications: [verified(fresh)] }),
        makeEvidence(suspect, { verifications }),
      ])]);
      const entry = byId(storage, suspect.id);
      expect(entry.decision).toBe('keep');
      expect(entry.reasons).toContain(testCase.reason);
      expect(byId(storage, fresh.id).reasons).toContain('last_verified_good_root');
    });
  }

  it('keeps a path point whose verification errored or found a mismatch', () => {
    const errored = makePoint({ kind: 'path', pathScope: 'uploads/a', completedAt: NOW - 20 * DAY });
    const mismatched = makePoint({ kind: 'path', pathScope: 'uploads/b', completedAt: NOW - 20 * DAY });
    const clean = makePoint({ kind: 'path', pathScope: 'uploads/c', completedAt: NOW - 20 * DAY });
    const storage = pointPlan([makeStorage([
      makeEvidence(errored, { verifications: [verified(errored, 'error')] }),
      makeEvidence(mismatched, { verifications: [verified(mismatched, 'mismatch')] }),
      makeEvidence(clean),
    ])]);
    expect(byId(storage, errored.id)).toMatchObject({ decision: 'keep', reasons: ['integrity_unverified'] });
    expect(byId(storage, mismatched.id)).toMatchObject({ decision: 'keep', reasons: ['integrity_mismatch'] });
    expect(byId(storage, clean.id)).toMatchObject({ decision: 'remove', reasons: ['over_age_limit'] });
  });

  it('keeps a complete point whose recorded evidence is internally inconsistent', () => {
    const fresh = anchor();
    const noCompletion = makePoint({ completedAt: null });
    const noSnapshot = makePoint({ snapshotId: null });
    const storage = pointPlan([makeStorage([
      makeEvidence(fresh, { verifications: [verified(fresh)] }),
      makeEvidence(noCompletion),
      makeEvidence(noSnapshot),
    ])]);
    expect(byId(storage, noCompletion.id)).toMatchObject({ decision: 'keep', reasons: ['evidence_inconsistent'] });
    expect(byId(storage, noSnapshot.id)).toMatchObject({ decision: 'keep', reasons: ['evidence_inconsistent'] });
  });

  it('records integrity, partial and future facts beside a hold', () => {
    const hold = (id: string) => [{
      pointId: id,
      holderKind: 'operator' as const,
      holderRef: 'keep',
      createdAt: NOW,
    }];
    const mismatched = makePoint({ completedAt: NOW - 40 * DAY });
    const future = makePoint({ completedAt: NOW + 60 * 60 * 1000 });
    const futureMismatch = makePoint({ completedAt: NOW + 60 * 60 * 1000 });
    const partial = makePoint({
      kind: 'path',
      pathScope: 'uploads/held',
      status: 'partial',
      completedAt: NOW - 20 * DAY,
      capture: { fileCount: 1, byteCount: 1, skippedCount: 2 },
    });
    const partialMismatch = makePoint({
      kind: 'path',
      pathScope: 'uploads/held-check',
      status: 'partial',
      completedAt: NOW - 20 * DAY,
      capture: { fileCount: 1, byteCount: 1, skippedCount: 2 },
    });
    const storage = pointPlan([makeStorage([
      makeEvidence(mismatched, {
        holds: hold(mismatched.id),
        verifications: [verified(mismatched, 'mismatch')],
      }),
      makeEvidence(future, {
        holds: hold(future.id),
        verifications: [verified(future)],
      }),
      makeEvidence(futureMismatch, {
        holds: hold(futureMismatch.id),
        verifications: [verified(futureMismatch, 'mismatch')],
      }),
      makeEvidence(partial, { holds: hold(partial.id) }),
      makeEvidence(partialMismatch, {
        holds: hold(partialMismatch.id),
        verifications: [verified(partialMismatch, 'mismatch')],
      }),
    ])]);
    expect(byId(storage, mismatched.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held', 'integrity_mismatch'],
    });
    expect(byId(storage, future.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held', 'evidence_inconsistent'],
    });
    expect(byId(storage, futureMismatch.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held', 'evidence_inconsistent', 'integrity_mismatch'],
    });
    expect(byId(storage, partial.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held', 'partial_capture'],
    });
    expect(byId(storage, partialMismatch.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held', 'partial_capture', 'integrity_mismatch'],
    });
  });

  it('does not let a future dated or unverified root take the last-good label', () => {
    const fresh = anchor();
    const future = makePoint({ completedAt: NOW + 60 * 60 * 1000 });
    const storage = pointPlan([makeStorage([
      makeEvidence(fresh, { verifications: [verified(fresh)] }),
      makeEvidence(future, { verifications: [verified(future)] }),
    ])]);
    expect(byId(storage, fresh.id).reasons).toContain('last_verified_good_root');
    expect(byId(storage, future.id).reasons).toEqual(['evidence_inconsistent']);
  });
});

describe('last verified good root', () => {
  it('holds the active repository root when an inactive repository has a newer one', () => {
    const active = makePoint({ repositoryId: ACTIVE_REPO, completedAt: NOW - 40 * DAY });
    const inactive = makePoint({ repositoryId: OTHER_REPO, completedAt: NOW - DAY });
    const storage = pointPlan([makeStorage([
      makeEvidence(active, { verifications: [verified(active)] }),
      makeEvidence(inactive, { verifications: [verified(inactive)] }),
    ])]);
    // Without repository scoping the newer inactive point would take the label
    // and the active repository's only verified root would expire.
    expect(byId(storage, active.id)).toMatchObject({ decision: 'keep', reasons: ['last_verified_good_root'] });
    expect(byId(storage, inactive.id).reasons).toEqual(['inactive_repository']);
  });

  it('holds the newest verified root of an older generation when the current one has none', () => {
    const old = makePoint({ storageId: 'storage-g1', storageGeneration: 1, completedAt: NOW - 40 * DAY });
    const currentPending = makePoint({
      storageId: 'storage-g2',
      storageGeneration: 2,
      status: 'pending',
      snapshotId: null,
      capture: null,
      completedAt: null,
    });
    const storage = pointPlan([makeStorage(
      [
        makeEvidence(old, { verifications: [verified(old)] }),
        makeEvidence(currentPending),
      ],
      { currentStorageId: 'storage-g2', currentGeneration: 2 },
    )]);
    expect(byId(storage, old.id)).toMatchObject({ decision: 'keep', reasons: ['last_verified_good_root'] });
    expect(byId(storage, currentPending.id)).toMatchObject({ decision: 'keep', reasons: ['pending_capture'] });
  });

  it('does not let a newer mismatched root displace the last verified good root', () => {
    const good = makePoint({ completedAt: NOW - 40 * DAY });
    const mismatched = makePoint({ completedAt: NOW - DAY });
    const storage = pointPlan([makeStorage([
      makeEvidence(good, { verifications: [verified(good)] }),
      makeEvidence(mismatched, { verifications: [verified(mismatched, 'mismatch')] }),
    ])]);
    expect(byId(storage, good.id).reasons).toContain('last_verified_good_root');
    expect(byId(storage, mismatched.id).reasons).toContain('integrity_mismatch');
  });
  it('never removes the last verified good root, even under a zero policy', () => {
    const only = makePoint({ completedAt: NOW - 40 * DAY });
    const result = evaluateRetentionPlan({
      now: NOW,
      activeRepositoryId: ACTIVE_REPO,
      storages: [makeStorage([
        makeEvidence(only, { verifications: [verified(only)] }),
      ])],
      policy: {
        version: 2,
        pathPoints: { maxAgeMs: 0, maxCount: 0 },
        rootPoints: { maxAgeMs: 0, maxCount: 0 },
      },
    });
    expect(result.storages[0].points[0]).toMatchObject({
      decision: 'keep',
      reasons: ['last_verified_good_root'],
    });
  });
});

describe('repository and determinism', () => {
  it('keeps points of a repository this node no longer writes to', () => {
    const point = makePoint({ repositoryId: OTHER_REPO, completedAt: NOW - 40 * DAY });
    const result = plan([makeStorage([makeEvidence(point, { verifications: [verified(point)] })])]);
    const entry = result.storages[0].points[0];
    expect(entry).toMatchObject({ decision: 'keep', reasons: ['inactive_repository'] });
    expect(result.warnings).toEqual(['Points recorded against a repository that is no longer active are kept.']);
  });

  it('keeps every point when no active repository is recorded', () => {
    const point = makePoint({ completedAt: NOW - 40 * DAY });
    const result = plan(
      [makeStorage([makeEvidence(point, { verifications: [verified(point)] })])],
      { activeRepositoryId: null },
    );
    expect(result.storages[0].points[0]).toMatchObject({ decision: 'keep' });
    expect(result.storages[0].points[0].reasons).toContain('inactive_repository');
    expect(result.warnings).toEqual(['No active repository is recorded, so every point is kept.']);
  });

  it('does not label a last good root when no active repository is recorded', () => {
    const point = makePoint({ completedAt: NOW - 40 * DAY });
    const result = plan(
      [makeStorage([makeEvidence(point, { verifications: [verified(point)] })])],
      { activeRepositoryId: null },
    );
    expect(result.storages[0].points[0].decision).toBe('keep');
    expect(result.storages[0].points[0].reasons).not.toContain('last_verified_good_root');
    expect(result.storages[0].points[0].reasons).toContain('inactive_repository');
  });

  it('produces the same plan for the same evidence in any input order', () => {
    const first = makePoint({ completedAt: NOW - 10 * DAY });
    const second = makePoint({ completedAt: NOW - 20 * DAY });
    const third = makePoint({ kind: 'path', pathScope: 'uploads/x', completedAt: NOW - 20 * DAY });
    const one = makeStorage([
      makeEvidence(first),
      makeEvidence(second),
      makeEvidence(third),
    ], { storageKey: 'a' });
    const oneReversed = makeStorage([
      makeEvidence(third),
      makeEvidence(second),
      makeEvidence(first),
    ], { storageKey: 'a' });
    const two = makeStorage([
      makeEvidence(makePoint({ completedAt: NOW - 5 * DAY })),
    ], { storageKey: 'b' });
    const forward = plan([one, two]);
    const backward = plan([two, oneReversed]);
    expect(forward).toEqual(backward);
    expect(forward.storages.map((storage) => storage.storageKey)).toEqual(['a', 'b']);
  });

  it('ranks equal completion times by id, so a tie cannot flip a decision', () => {
    const points = Array.from({ length: 11 }, (_, index) => makePoint({
      id: `tie-${String(index).padStart(2, '0')}`,
      completedAt: NOW - 40 * DAY,
    }));
    // Reverse the input: with equal completion times a stable sort would keep
    // the arrival order and pick tie-10 as newest, so this proves the explicit
    // id tie-break instead of relying on how the rows happened to arrive.
    const storage = pointPlan([makeStorage(
      [...points].reverse().map((point) => makeEvidence(point, { verifications: [verified(point)] })),
    )]);
    const last = byId(storage, 'tie-10');
    expect(last.decision).toBe('remove');
    expect(last.reasons).toContain('over_count_limit');
    // The newest by tie-break is the last-good root, and it is held.
    expect(byId(storage, 'tie-00').reasons).toEqual(['last_verified_good_root']);
  });

  it('gives every point a decision and a reason, and never mixes a protective fact into a removal', () => {
    const freshRoot = makePoint({ completedAt: NOW - DAY });
    const oldRoot = makePoint({ completedAt: NOW - 40 * DAY });
    const oldPath = makePoint({ kind: 'path', pathScope: 'uploads/old', completedAt: NOW - 20 * DAY });
    const held = makePoint({ kind: 'path', pathScope: 'uploads/held', completedAt: NOW - 20 * DAY });
    const result = plan([makeStorage([
      makeEvidence(freshRoot, { verifications: [verified(freshRoot)] }),
      makeEvidence(oldRoot, { verifications: [verified(oldRoot)] }),
      makeEvidence(oldPath),
      makeEvidence(held, {
        holds: [{ pointId: held.id, holderKind: 'operator', holderRef: 'keep', createdAt: NOW }],
      }),
    ])]);
    const evaluated = result.storages.flatMap((storage) => storage.points);
    for (const entry of evaluated) {
      expect(entry.reasons.length).toBeGreaterThan(0);
      const removalFacts = entry.reasons.filter(
        (reason) => reason === 'over_age_limit' || reason === 'over_count_limit',
      );
      expect(entry.decision).toBe(removalFacts.length > 0 ? 'remove' : 'keep');
      if (entry.decision === 'remove') {
        expect(entry.reasons.every(
          (reason) => reason === 'over_age_limit' || reason === 'over_count_limit',
        )).toBe(true);
      }
    }
    expect(result.summary).toEqual({
      storageCount: 1,
      pointCount: 4,
      keep: 2,
      remove: 2,
      held: 1,
      lastVerifiedGoodRoot: 1,
    });
  });
});

// --- Stored evidence and the HTTP surface -----------------------------------

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let nodeAdminCookie: string;
let deployerCookie: string;
let points: typeof import('../services/recovery/recoveryPoints');
let repos: typeof import('../services/recovery/repositories');
let identities: typeof import('../services/recovery/storageIdentity');
let retentionPlan: typeof import('../services/recovery/retentionPlan');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');

const VIEWER = 'viewer-retention';
const VIEWER_PASS = 'viewer-retention-pass';
const NODE_ADMIN = 'node-admin-retention';
const NODE_ADMIN_PASS = 'node-admin-retention-pass';
const DEPLOYER = 'deployer-retention';
const DEPLOYER_PASS = 'deployer-retention-pass';
const ENGINE = 'docker-engine:retention-test';

let fixture = 0;

async function createRepository(locator: string) {
  return repos.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE,
    kind: 'local_volume',
    locator,
    failureDomain: 'same_failure_domain',
  });
}

async function observeStorage(
  repo: Awaited<ReturnType<typeof createRepository>>,
  options: { token?: string; locator?: string; dependents?: Array<{ stackName: string; serviceName: string | null }>; now?: number } = {},
) {
  return identities.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: ENGINE,
    kind: 'named_volume',
    locator: options.locator ?? `retention_data_${++fixture}`,
    generationToken: options.token ?? `token-${fixture}`,
    dependents: options.dependents ?? [{ stackName: 'web', serviceName: 'db' }],
  }, options.now ?? NOW);
}

function beginPoint(
  storage: Awaited<ReturnType<typeof observeStorage>>,
  repo: Awaited<ReturnType<typeof createRepository>>,
  kind: 'root' | 'path' = 'root',
  pathScope?: string,
) {
  const store = points.RecoveryPointStore.getInstance();
  const common = {
    storageId: storage.id,
    expectedGenerationToken: storage.generationToken,
    repositoryId: repo.id,
    trigger: kind === 'path' ? 'pre_change' as const : 'manual' as const,
    actor: 'admin',
    sourceOperationId: `retention-op-${++fixture}`,
    sourceNodeKey: ENGINE,
    engineId: 'retention-engine',
  };
  return kind === 'path'
    ? store.begin({ ...common, kind: 'path', pathScope: pathScope ?? '' }, NOW - 40 * DAY)
    : store.begin({ ...common, kind: 'root' }, NOW - 40 * DAY);
}

function finishPoint(point: RecoveryPoint, at = NOW - 40 * DAY) {
  return points.RecoveryPointStore.getInstance().finalize(point.id, {
    status: 'succeeded',
    evidence: {
      snapshotId: `snapshot-${point.id}`,
      capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
      exclusions: [],
      consistency: 'crash_consistent_live',
    },
  }, at);
}

function verifyRepository(repoId: string) {
  return points.RecoveryPointStore.getInstance().recordVerificationForRepository(
    repoId,
    'engine_check_metadata',
    'verified',
    `verify-op-${++fixture}`,
    NOW - DAY,
  );
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const index = await import('../index');
  app = index.app;
  points = await import('../services/recovery/recoveryPoints');
  repos = await import('../services/recovery/repositories');
  identities = await import('../services/recovery/storageIdentity');
  retentionPlan = await import('../services/recovery/retentionPlan');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  adminCookie = await loginAsTestAdmin(app);

  const bcrypt = (await import('bcrypt')).default;
  const { DatabaseService } = await import('../services/DatabaseService');
  const database = DatabaseService.getInstance();
  database.addUser({
    username: VIEWER,
    password_hash: await bcrypt.hash(VIEWER_PASS, 1),
    role: 'viewer',
  });
  database.addUser({
    username: NODE_ADMIN,
    password_hash: await bcrypt.hash(NODE_ADMIN_PASS, 1),
    role: 'node-admin',
  });
  database.addUser({
    username: DEPLOYER,
    password_hash: await bcrypt.hash(DEPLOYER_PASS, 1),
    role: 'deployer',
  });
  const login = async (username: string, password: string) => {
    const response = await request(app).post('/api/auth/login').send({ username, password });
    const cookies = response.headers['set-cookie'] as unknown as string[] | undefined;
    const cookie = Array.isArray(cookies) ? cookies[0] : String(response.headers['set-cookie']);
    expect(cookie).toBeTruthy();
    return cookie;
  };
  viewerCookie = await login(VIEWER, VIEWER_PASS);
  nodeAdminCookie = await login(NODE_ADMIN, NODE_ADMIN_PASS);
  deployerCookie = await login(DEPLOYER, DEPLOYER_PASS);
});

afterAll(() => cleanupTestDb(tmpDir));

describe('stored evidence', () => {
  it('reads one snapshot, so a hold committed between the point and hold reads is a later fact', async () => {
    const repo = await createRepository(`retention_snapshot_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const point = finishPoint(beginPoint(storage, repo, 'path', 'uploads/snapshot'));

    const db = recoveryDbModule.recoveryDb();
    const Database = (await import('better-sqlite3')).default;
    const writer = new Database(db.name);
    const originalJournal = db.pragma('journal_mode', { simple: true }) as string;
    expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');

    const originalPrepare = db.prepare.bind(db);
    const mutable = db as unknown as { prepare: typeof db.prepare };
    let injected = false;
    mutable.prepare = ((sql: string) => {
      const statement = originalPrepare(sql);
      if (injected || !sql.includes('FROM recovery_points ORDER BY started_at, id')) return statement;
      const all = (statement.all as unknown as (...args: unknown[]) => unknown[]).bind(statement);
      return {
        all: (...args: unknown[]) => {
          const rows = all(...args);
          if (!injected) {
            injected = true;
            // A second connection commits a hold while the plan is between its
            // point read and its hold read. The plan's read transaction has
            // already fixed its snapshot, so the hold is a later fact.
            writer.prepare(`
              INSERT INTO recovery_point_holds (point_id, holder_kind, holder_ref, created_at)
              VALUES (?, 'operator', 'mid-read', ?)
            `).run(point.id, NOW);
          }
          return rows;
        },
      } as unknown as typeof statement;
    }) as typeof db.prepare;

    try {
      const duringRead = retentionPlan.buildRetentionPlan({ now: NOW });
      const planned = duringRead.storages
        .find((entry) => entry.storageKey === storage.storageKey)!
        .points.find((entry) => entry.pointId === point.id)!;
      expect(injected).toBe(true);
      expect(planned).toMatchObject({ decision: 'remove', reasons: ['over_age_limit'] });

      const after = retentionPlan.buildRetentionPlan({ now: NOW });
      const replanned = after.storages
        .find((entry) => entry.storageKey === storage.storageKey)!
        .points.find((entry) => entry.pointId === point.id)!;
      expect(replanned).toMatchObject({ decision: 'keep', reasons: ['held'] });
    } finally {
      mutable.prepare = originalPrepare;
      writer.close();
      db.pragma(`journal_mode = ${originalJournal}`);
    }
  });

  it('reads one latest verification per point, with a failed check winning a tie', async () => {
    const repo = await createRepository(`retention_latest_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const laterWins = finishPoint(beginPoint(storage, repo));
    const tie = finishPoint(beginPoint(storage, repo));
    const db = recoveryDbModule.recoveryDb();
    const insert = db.prepare(`
      INSERT INTO recovery_point_verifications
        (id, point_id, method, result, verified_at, operation_id)
      VALUES (?, ?, 'engine_check_metadata', ?, ?, NULL)
    `);
    insert.run(randomUUID(), laterWins.id, 'verified', NOW - 2 * DAY);
    insert.run(randomUUID(), laterWins.id, 'mismatch', NOW - DAY);
    insert.run(randomUUID(), tie.id, 'verified', NOW - DAY);
    insert.run(randomUUID(), tie.id, 'error', NOW - DAY);

    const originalPrepare = db.prepare.bind(db);
    const mutable = db as unknown as { prepare: typeof db.prepare };
    let rowsRead: number | null = null;
    mutable.prepare = ((sql: string) => {
      const statement = originalPrepare(sql);
      if (!sql.includes('FROM recovery_point_verifications')) return statement;
      const all = (statement.all as unknown as (...args: unknown[]) => unknown[]).bind(statement);
      return {
        all: (...args: unknown[]) => {
          const rows = all(...args);
          rowsRead = rows.length;
          return rows;
        },
      } as unknown as typeof statement;
    }) as typeof db.prepare;

    try {
      const result = retentionPlan.buildRetentionPlan({ now: NOW });
      const planned = result.storages
        .find((entry) => entry.storageKey === storage.storageKey)!
        .points;
      // Two points, four stored verification rows. The read returns one row per
      // point, so the plan does not grow with every repository check.
      expect(rowsRead).toBe(2);
      expect(planned.find((entry) => entry.pointId === laterWins.id)!.latestVerification)
        .toMatchObject({ result: 'mismatch', verifiedAt: NOW - DAY });
      expect(planned.find((entry) => entry.pointId === laterWins.id)!.reasons)
        .toContain('integrity_mismatch');
      expect(planned.find((entry) => entry.pointId === tie.id)!.latestVerification)
        .toMatchObject({ result: 'error', verifiedAt: NOW - DAY });
      expect(planned.find((entry) => entry.pointId === tie.id)!.reasons)
        .toContain('integrity_unverified');
    } finally {
      mutable.prepare = originalPrepare;
    }
  });

  it('keeps a stored point with a blank snapshot id out of the ranks and the last-good label', async () => {
    const repo = await createRepository(`retention_blank_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const real = finishPoint(beginPoint(storage, repo));
    const blankId = randomUUID();
    const db = recoveryDbModule.recoveryDb();
    db.prepare(`
      INSERT INTO recovery_points
        (id, schema_version, storage_id, storage_generation, kind, path_scope, repository_id,
         snapshot_id, status, consistency, capture_json, exclusions_json, trigger_kind, actor,
         source_operation_id, source_node_key, engine_id, capability_version, started_at,
         completed_at, failure_class)
      VALUES (?, 1, ?, ?, 'root', NULL, ?, '', 'succeeded', 'unknown', ?, '[]', 'manual', 'admin',
              ?, ?, 'retention-engine', 1, ?, ?, NULL)
    `).run(
      blankId,
      storage.id,
      storage.generation,
      repo.id,
      JSON.stringify({ fileCount: 1, byteCount: 1, skippedCount: 0 }),
      `retention-op-blank-${fixture}`,
      ENGINE,
      NOW - 39 * DAY,
      NOW - 2 * DAY,
    );
    // A repository check includes a row whose snapshot id is blank because the
    // schema only requires a non-null string. The evaluator has to reject it.
    verifyRepository(repo.id);

    const result = retentionPlan.buildRetentionPlan({ now: NOW });
    const points = result.storages.find((entry) => entry.storageKey === storage.storageKey)!.points;
    expect(points.find((entry) => entry.pointId === blankId)).toMatchObject({
      decision: 'keep',
      reasons: ['evidence_inconsistent'],
      rank: null,
    });
    expect(points.find((entry) => entry.pointId === blankId)!.reasons)
      .not.toContain('last_verified_good_root');
    expect(points.find((entry) => entry.pointId === real.id)).toMatchObject({
      decision: 'keep',
      reasons: ['last_verified_good_root'],
    });
  });

  it('re-evaluates after a hold arrives, so a stale preview cannot authorize removal', async () => {
    const repo = await createRepository(`retention_race_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const point = finishPoint(beginPoint(storage, repo, 'path', 'uploads/db'));

    const before = retentionPlan.buildRetentionPlan({ now: NOW });
    const planned = before.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(planned.points.find((entry) => entry.pointId === point.id)).toMatchObject({
      decision: 'remove',
      reasons: ['over_age_limit'],
    });

    points.RecoveryPointStore.getInstance().addHold({ pointId: point.id, holderKind: 'operator', holderRef: 'keep-until-reviewed' }, NOW);

    const after = retentionPlan.buildRetentionPlan({ now: NOW });
    const replanned = after.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(replanned.points.find((entry) => entry.pointId === point.id)).toMatchObject({
      decision: 'keep',
      reasons: ['held'],
    });
  });

  it('keeps a capture a crash left pending and later settles as completion unknown', async () => {
    const repo = await createRepository(`retention_crash_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const pending = beginPoint(storage, repo);

    const first = retentionPlan.buildRetentionPlan({ now: NOW });
    const firstStorage = first.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(firstStorage.points.find((entry) => entry.pointId === pending.id)).toMatchObject({
      decision: 'keep',
      reasons: ['pending_capture'],
    });

    points.RecoveryPointStore.getInstance().finalize(pending.id, { status: 'completion_unknown' }, NOW - DAY);
    const second = retentionPlan.buildRetentionPlan({ now: NOW });
    const secondStorage = second.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(secondStorage.points.find((entry) => entry.pointId === pending.id)).toMatchObject({
      decision: 'keep',
      reasons: ['completion_unknown'],
    });
  });

  it('keeps an orphaned last good root after its stack and generation are gone', async () => {
    const repo = await createRepository(`retention_orphan_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const locator = `retention_orphan_data_${++fixture}`;
    const first = await observeStorage(repo, { locator, token: `orphan-token-${fixture}`, dependents: [{ stackName: 'web', serviceName: 'db' }] });
    const older = finishPoint(beginPoint(first, repo));
    const lastGood = finishPoint(beginPoint(first, repo), NOW - 35 * DAY);
    verifyRepository(repo.id);

    // The volume was recreated and its last dependent stack was deleted.
    await observeStorage(repo, { locator, token: `orphan-token-${fixture}-next`, dependents: [] });

    const result = retentionPlan.buildRetentionPlan({ now: NOW });
    const storage = result.storages.find((entry) => entry.storageKey === first.storageKey)!;
    expect(storage.currentGeneration).toBe(2);
    expect(storage.points.find((entry) => entry.pointId === lastGood.id)).toMatchObject({
      decision: 'keep',
      reasons: ['last_verified_good_root'],
    });
    expect(storage.points.find((entry) => entry.pointId === older.id)).toMatchObject({
      decision: 'remove',
      reasons: ['over_age_limit'],
    });
  });

  it('keeps points an unsettled restore intent names, and releases a settled one', async () => {
    const repo = await createRepository(`retention_reference_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const target = finishPoint(beginPoint(storage, repo, 'path', 'uploads/target'));
    const preRestore = finishPoint(beginPoint(storage, repo, 'path', 'uploads/pre-restore'));
    const db = recoveryDbModule.recoveryDb();
    const operationId = randomUUID();
    const intentId = randomUUID();
    db.prepare(`
      INSERT INTO recovery_operations
        (id, idempotency_key, kind, point_id, actor, transport, state, process_epoch, created_at, updated_at)
      VALUES (?, ?, 'restore', ?, 'admin', 'local', 'running', 'epoch-test', ?, ?)
    `).run(operationId, `idem-${operationId}`, target.id, NOW - 2 * DAY, NOW - DAY);
    db.prepare(`
      INSERT INTO recovery_restore_intents
        (id, operation_id, point_id, target_mode, target_volume, phase, pre_restore_point_id,
         actor, process_epoch, created_at, updated_at)
      VALUES (?, ?, ?, 'staged_overwrite', ?, 'materializing', ?, 'admin', 'epoch-test', ?, ?)
    `).run(intentId, operationId, target.id, `retention_target_${fixture}`, preRestore.id, NOW - 2 * DAY, NOW - DAY);

    const referenced = retentionPlan.buildRetentionPlan({ now: NOW });
    const referencedStorage = referenced.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(referencedStorage.points.find((entry) => entry.pointId === target.id)).toMatchObject({
      decision: 'keep',
      reasons: ['referenced'],
    });
    expect(referencedStorage.points.find((entry) => entry.pointId === preRestore.id)).toMatchObject({
      decision: 'keep',
      reasons: ['referenced'],
    });

    db.prepare("UPDATE recovery_restore_intents SET phase = 'committed' WHERE id = ?").run(intentId);
    const settled = retentionPlan.buildRetentionPlan({ now: NOW });
    const settledStorage = settled.storages.find((entry) => entry.storageKey === storage.storageKey)!;
    expect(settledStorage.points.find((entry) => entry.pointId === preRestore.id)).toMatchObject({
      decision: 'remove',
      reasons: ['over_age_limit'],
    });
  });

  it('keeps points recorded against a repository that is no longer active', async () => {
    const oldRepo = await createRepository(`retention_old_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(oldRepo.id);
    const storage = await observeStorage(oldRepo);
    const point = finishPoint(beginPoint(storage, oldRepo));
    const newRepo = await createRepository(`retention_new_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(newRepo.id);

    const result = retentionPlan.buildRetentionPlan({ now: NOW });
    const entry = result.storages
      .find((item) => item.storageKey === storage.storageKey)!
      .points.find((item) => item.pointId === point.id)!;
    expect(entry).toMatchObject({ decision: 'keep' });
    expect(entry.reasons).toContain('inactive_repository');
    expect(result.warnings).toContain('Points recorded against a repository that is no longer active are kept.');
  });
});

describe('GET /api/recovery/retention/plan', () => {
  it('answers an administrator with the dry-run plan and removes nothing', async () => {
    const repo = await createRepository(`retention_route_repo_${++fixture}`);
    repos.RecoveryRepositoryStore.getInstance().setActive(repo.id);
    const storage = await observeStorage(repo);
    const root = finishPoint(beginPoint(storage, repo));
    const pathPoint = finishPoint(beginPoint(storage, repo, 'path', 'uploads/route'), NOW - 20 * DAY);
    verifyRepository(repo.id);
    const before = points.RecoveryPointStore.getInstance().listForStorage(storage.id).length;
    const operationsBefore = (recoveryDbModule.recoveryDb().prepare(
      'SELECT COUNT(*) AS count FROM recovery_operations',
    ).get() as { count: number }).count;

    const response = await request(app)
      .get('/api/recovery/retention/plan')
      .set('Cookie', adminCookie)
      .expect(200);

    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.dryRun).toBe(true);
    expect(response.body.policy).toEqual(DEFAULT_RETENTION_POLICY);
    expect(response.body.generatedAt).toBeTypeOf('number');
    const listed = response.body.storages.find((entry: { storageKey: string }) => entry.storageKey === storage.storageKey);
    expect(listed).toBeDefined();
    const rootPlan = listed.points.find((entry: { pointId: string }) => entry.pointId === root.id);
    expect(rootPlan).toMatchObject({
      kind: 'root',
      pathScope: null,
      decision: 'keep',
      reasons: ['last_verified_good_root'],
      storage: { storageKey: storage.storageKey, state: 'current' },
    });
    const pathPlan = listed.points.find((entry: { pointId: string }) => entry.pointId === pathPoint.id);
    expect(pathPlan).toMatchObject({
      kind: 'path',
      pathScope: 'uploads/route',
      decision: 'remove',
      reasons: ['over_age_limit'],
    });
    expect(JSON.stringify(response.body)).not.toContain('snapshot-');

    const after = points.RecoveryPointStore.getInstance().listForStorage(storage.id).length;
    const operationsAfter = (recoveryDbModule.recoveryDb().prepare(
      'SELECT COUNT(*) AS count FROM recovery_operations',
    ).get() as { count: number }).count;
    expect(after).toBe(before);
    expect(operationsAfter).toBe(operationsBefore);
  });

  it('refuses every role without system settings, including a node administrator', async () => {
    for (const cookie of [viewerCookie, nodeAdminCookie, deployerCookie]) {
      const response = await request(app)
        .get('/api/recovery/retention/plan')
        .set('Cookie', cookie)
        .expect(403);
      expect(response.body.errorClass).toBe('permission_denied');
    }
  });
});
